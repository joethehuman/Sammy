import { canvasSize as D, spriteSize as S, type Sprite } from "./art";
import type { Motion } from "./swim";

type Part = "crest" | "rear" | "cheek" | "far" | "fin" | "farFin";
type Patch = {
  nodes: Float32Array;
  tri: Uint16Array;
  map: Part;
  layer: Uint32Array;
  p: Float32Array;
};

// Project both cheeks, the back and the three visible fins from the common
// three-quarter view. Coordinates are in source pixels, with a 20px margin
// for the turned silhouette. All frames reuse the same mesh and pixel buffers.
export function turnPuppet(sprite: Sprite) {
  const { base } = sprite,
    transparent = 0;
  const { min, max, round, floor, ceil, sin, cos, abs, PI } = Math;
  const offset = (D - S) / 2,
    rad = 0.90757; // 52 degrees
  const sy = sin(rad),
    cy = cos(rad);
  const clamp = (v: number, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
  const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
  const smooth = (f: number, a: number, b: number) => {
    const t = clamp((f - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const pixelAt = (arr: Uint32Array, x: number, y: number) =>
    x < 0 || x >= S || y < 0 || y >= S ? transparent : arr[(y | 0) * S + (x | 0)];
  const table = (ys: number[], y: number) => {
    for (let j = 2; j < ys.length; j += 2)
      if (y <= ys[j]) return lerp(ys[j - 1], ys[j + 1], clamp((y - ys[j - 2]) / (ys[j] - ys[j - 2])));
    return ys[ys.length - 1];
  };
  // Calibrated meridians in the common 144-pixel Reef sprite. For each height,
  // pin the existing center of the muzzle, the shoulder and the width seen head-on.
  const centerline = [
    41, 93, 44, 98, 49, 103, 55, 106, 65, 108, 69, 109, 72, 115, 75, 119, 78, 117, 82, 113, 87, 110, 91, 109,
    99, 104, 105, 98, 111, 90, 115, 80, 118, 70,
  ];
  const shoulder = [
    41, 82, 44, 75, 48, 68, 53, 64, 60, 58, 68, 53, 75, 51, 83, 49, 93, 51, 102, 52, 110, 56, 115, 59, 118, 63,
  ];
  const breadth = [
    41, 9, 43, 15, 45, 20, 48, 25, 52, 30, 56, 34.5, 60, 37, 67, 40, 72, 41, 80, 42, 89, 40, 98, 36, 105, 30,
    112, 22, 116, 13, 118, 7,
  ];
  const rim = [
    41, 103, 43, 109, 45, 114, 47, 120, 49, 124, 51, 128, 54, 132, 56, 134, 61, 136, 66, 137, 69, 139, 71, 142,
    74, 143, 78, 140, 84, 134, 90, 127, 95, 124, 99, 120, 104, 115, 108, 108, 111, 100, 113, 95, 115, 86, 117,
    80, 118, 77,
  ];
  const crest = [41, 81, 43, 80, 44, 77, 45, 71, 47, 67, 49, 65, 52, 61, 53, 58, 56, 54, 59, 51, 61, 49];
  // Inclusive start / exclusive end of the two pectoral fins in their rest pose.
  const leftFin = [
    52, 52, 47, 47, 45, 45, 43, 43, 41, 41, 39, 39, 37, 37, 37, 37, 34, 34, 34, 34, 34, 32, 32, 32, 32, 32, 32,
    29, 29, 29, 29, 29, 29, 29, 31, 31,
  ];
  const rightFin = [
    59, 65, 72, 74, 75, 75, 75, 75, 75, 73, 73, 73, 71, 69, 69, 67, 67, 66, 65, 63, 63, 62, 62, 61, 61, 58, 55,
    55, 52, 52, 47, 47, 43, 43, 39, 39,
  ];
  const lower = [113, 110, 109, 107, 105, 103, 100, 98, 97, 95, 94];
  const belly = [90, 46, 98, 37, 103, 40, 109, 45, 113, 51, 115, 56, 116, 61, 117, 63, 118, 63];
  const [body, top, close, back] = Array.from({ length: 4 }, () => new Uint32Array(S * S));
  function splitArt(texture: Uint32Array) {
    body.set(texture);
    for (let y = 0; y < S; y++) {
      const cut = round(table(crest, y));
      const idx = clamp(y - 90, 0, 35);
      const left = leftFin[idx],
        right = rightFin[idx];
      const flank = lower[y - 105] ?? 94;
      for (let x = 0, k = y * S; k < (y + 1) * S; k++, x++) {
        const col = texture[k];
        if (col === transparent) continue;
        let layer;
        if (y < 60 && x >= 39 && x < 85 && (y < 41 || x < cut)) layer = top;
        else if (y >= 90 && x >= left && x < right && x < 80) layer = close;
        else if (y >= 105 && x >= flank) layer = back;
        if (layer) {
          layer[k] = col;
          body[k] = transparent;
        }
      }
      if (y >= 99 && y <= 114) {
        // Keep the far flipper rooted under the chin when it comes into view.
        // Use its own leading-edge texels to continue through the hidden joint.
        const a = round(94 + max(0, 105 - y) * 0.55),
          b = round(107 + clamp((y - 99) / 8) * 5);
        for (let x = a; x <= b; x++) {
          const k = y * S + x;
          if (back[k] === transparent && texture[k] !== transparent)
            back[k] =
              x === a || x === b
                ? base[22 * S + 47]
                : base[115 * S + clamp(100 + round((x - a) * 0.72), 100, 113)];
        }
      }
      if (y >= 90 && y <= 118) {
        const begin = round(table(belly, y)),
          sample = pixelAt(texture, max(right + 2, 70), y);
        for (let x = max(begin, left); x < max(right, 63); x++) {
          const k = y * S + x;
          if (body[k] === transparent) body[k] = x < begin + 2 ? base[47 + S * 22] : sample;
        }
      }
      // Continue the dorsal root behind the head. These texels stay hidden
      // at the reference bearing and appear only as the snout tips down.
      if (y >= 41 && y <= 56) {
        for (let x = max(52, cut); x < min(81, cut + 14); x++) {
          const k = y * S + x;
          if (top[k] === transparent) top[k] = top[k - S] === transparent ? base[34 * S + 60] : top[k - S];
        }
      }
    }
  }
  // A stable root and the same stroke govern both views of each fin.
  // Parameterize matching spans of the real sprite instead of switching
  // masks when a fin passes behind the belly.
  splitArt(base);
  const paintRows = (arr: Uint32Array, y0: number, y1: number) => {
    const stops: [number, number][] = [];
    for (let y = y0; y < y1; y++) {
      let a = 0,
        b = S;
      while (a < S && arr[y * S + a] === transparent) a++;
      while (b > a && arr[y * S + b - 1] === transparent) b--;
      stops[y] = [a, b];
    }
    return { stops, y0, y1 };
  };
  const dorsal = paintRows(top, 22, 57),
    flipper = paintRows(close, 90, 126),
    hidden = paintRows(back, 99, 126);
  function across(shape: ReturnType<typeof paintRows>, y: number, u: number) {
    const { stops, y0, y1 } = shape;
    const j = clamp(y - 0.5, y0, y1 - 1),
      i = floor(j),
      a = stops[i],
      b = stops[min(i + 1, y1 - 1)];
    return lerp(lerp(a[0], a[1], u), lerp(b[0], b[1], u), j - i);
  }
  function painted(arr: Uint32Array, shape: ReturnType<typeof paintRows>, y: number, u: number) {
    const row = clamp(floor(y), shape.y0, shape.y1 - 1),
      pair = shape.stops[row];
    const x = clamp(floor(lerp(pair[0], pair[1], u)), pair[0], pair[1] - 1);
    return arr[row * S + x];
  }
  function tint(a: number, b: number, t: number) {
    if (t <= 0 || !b || a === b) return a;
    if (t >= 1 || !a) return b;
    const w = round(t * 256),
      v = 256 - w;
    return (
      0xff000000 |
      ((((a & 0xff00ff) * v + (b & 0xff00ff) * w + 0x800080) >>> 8) & 0xff00ff) |
      ((((a & 0xff00) * v + (b & 0xff00) * w + 0x8000) >>> 8) & 0xff00)
    );
  }
  // Solve depth from the front meridian and the reference bearing.
  // Draw back to front. The far fin is composited against the belly
  // in the final pass to keep the overlap continuous at the midline.
  const patches: Patch[] = [];
  function surface(
    n: number,
    m: number,
    shape: (u: number, v: number) => number[],
    map: Part,
    layer: Uint32Array,
  ) {
    const nodes: number[] = [],
      tri: number[] = [];
    for (let j = 0; j <= m; j++)
      for (let i = 0; i <= n; i++) {
        const raw = shape(i / n, j / m);
        const [x, y, front, , fx, fy] = raw;
        // Rest XY, front X, depth, front Y, mirrored UV, horizontal fraction.
        nodes.push(x, y, front, (x - 72 - front * cy) / sy, raw[3] ?? y, fx ?? x, fy ?? y, i / n);
        if (i < n && j < m) {
          const k = j * (n + 1) + i;
          tri.push(k, k + 1, k + n + 1, k + 1, k + n + 2, k + n + 1);
        }
      }
    patches.push({
      nodes: new Float32Array(nodes),
      tri: new Uint16Array(tri),
      map,
      layer,
      p: new Float32Array((m + 1) * (n + 1) * 7),
    });
  }
  const head = (near: boolean, u: number, y: number) => {
    const m = table(centerline, y),
      root = table(shoulder, y),
      w = table(breadth, y);
    const x = m - (m - root) * u;
    const f = w * sin(PI * 0.5 * u);
    if (near) return [x, y, -f];
    const yr =
      y -
      table([41, 0, 47, -1, 54, 0.5, 60, 2.7, 70, 4.5, 76, 3.3, 82, 1, 91, 0, 118, 0], y) * smooth(u, 0, 0.38);
    const mid = table(centerline, yr);
    const xr = mid + (table(rim, yr) + 1.25 - mid) * sin(PI * 0.5 * u);
    return [xr, yr, f, y, x, y];
  };
  surface(
    4,
    70,
    (u, v) => {
      const y = 22 + v * 35,
        x = across(dorsal, y, u),
        mid = across(dorsal, y, 0.5);
      const halfWidth = table([22, 2.7, 27, 5.4, 39, 8.5, 51, 9.1, 57, 8], y);
      return [x, y, (u * 2 - 1) * halfWidth, y - 4 * clamp((58 - y) / 36), mid, y];
    },
    "crest",
    top,
  );
  surface(
    25,
    45,
    (u, v) => {
      const y = 39 + 81 * v,
        x0 = table(shoulder, y),
        x = u * x0;
      const f = table(breadth, y) * smooth(x, 11, x0);
      return [x, y, -f, y + 10 * smooth(x, 33, 12) * smooth(y, 72, 54)];
    },
    "rear",
    body,
  );
  surface(22, 48, (u, v) => head(true, u, 40 + 79 * v), "cheek", body);
  surface(22, 48, (u, v) => head(false, u, 40 + 79 * v), "far", body);
  for (const far of [true, false]) {
    surface(
      5,
      72,
      (u, v) => {
        const ny = 90 + 36 * v,
          nx = across(flipper, ny, u);
        const refY = 99 + 27 * v,
          refX = across(hidden, refY, 1 - u);
        const width = 64 - (nx - 29) * 0.844,
          frontY = ny - 5 * clamp((ny - 96) / 30);
        return far ? [refX, refY, width, frontY, nx, ny] : [nx, ny, -width, frontY, nx, ny];
      },
      far ? "farFin" : "fin",
      far ? back : close,
    );
  }

  const frame = new Uint32Array(D * D),
    output = new Uint32Array(D * D);
  const outline = base[22 * S + 47];
  function render(pose: Motion["pose"], state: Motion["state"]) {
    const { turn, nod, roll, flex, follow, look, up } = pose;
    const tex = sprite.paint(state);
    const sign = turn < 0 ? -1 : 1;
    const mag = clamp(abs(turn)),
      alpha = mag * rad;
    const right = sin(alpha),
      lateral = cos(alpha),
      ref = right / sy;
    const pitch = sin(nod),
      rp = cos(nod),
      bank = sin(roll),
      rb = cos(roll);
    const reveal = smooth(mag, 0.35, 0.89),
      finReveal = smooth(mag, 0.25, 0.97);
    const edgeStrength = 1 - smooth(mag, 0.73, 0.9999);
    const crestMix = 0.5 * (1 - smooth(mag, 0, 0.35));
    const seeing = state.faceFrame % 5 === 0;
    const dx = seeing ? clamp(look * sign, -3, 0) : 0,
      dy = seeing ? clamp(up, -1, 1) : 0;
    const irisLeft = (5.15 - dx) / 19,
      irisRight = (9.86 + dx * 0.59) / 13;
    const centerEye = lerp(irisLeft, irisRight, reveal);
    // Move the actual iris within each painted lid. Subpixel offsets here let
    // the glint follow the turn without snapping between source columns.
    function faceColor(x: number, y: number, other: boolean) {
      const a = other ? 123 : 84,
        b = other ? 58 : 60,
        w = other ? 7 : 10,
        h = other ? 8 : 10;
      const ix = other ? dx * 0.59 : dx;
      if (x >= a + ix && x < a + w && y >= b && y < b + h && (y >= b + 1 || x >= a + 1)) {
        x = min(x - ix, a + w - 0.001);
        y = clamp(y - (other ? 0.7 : 1) * dy, b, b + h - 0.001);
      }
      return pixelAt(body, x, y);
    }
    frame.fill(0);
    // At the painted bearing no sampling, rescaling or approximation is needed.
    if (mag === 1 && !nod && !roll && !flex && !follow && !dx && !dy) {
      for (let y = 0; y < S; y++)
        for (let x = 0; x < S; x++)
          frame[(y + offset) * D + offset + (sign > 0 ? x : S - 1 - x)] = tex[y * S + x];
      return frame;
    }
    // Only face and mouth pixels change. Preserve all the covered joints.
    for (let y = 43; y < 74; y++) body.set(tex.subarray(y * S + 74, y * S + 133), y * S + 74);
    for (let y = 79; y < 100; y++) body.set(tex.subarray(y * S + 86, y * S + 126), y * S + 86);
    for (const patch of patches) {
      const { nodes, tri, map, layer, p } = patch;
      const fin = map === "fin",
        farFin = map === "farFin",
        far = map === "far";
      const isBack = map === "rear",
        isTop = map === "crest";
      for (let i = 0, j = 0; i < nodes.length; i += 8, j += 7) {
        const x = nodes[i],
          y = nodes[i + 1],
          f = nodes[i + 2],
          z = nodes[i + 3],
          h = nodes[i + 4],
          u = nodes[i + 5],
          v = nodes[i + 6];
        let X = f * lateral + z * right,
          Y = lerp(h, y, ref),
          Z = z * lateral - f * right;
        if (far || farFin) Z = lerp(((u - 72 + f * cy) * lateral) / sy - f * right, Z, ref);
        if (isBack) {
          const tip = smooth(x, 36, 7);
          X += tip * (flex * right * 0.72 + follow * sign * 2.4);
          Y += tip * flex * 1.23;
        } else if (isTop) {
          Z = lerp((u - 72) / sy, z, ref) * lateral - f * right;
          X += smooth(y, 44, 22) * (0.45 * flex * right + 0.55 * follow * sign);
        } else if (fin || farFin) {
          const tip = smooth(v, 98, 126);
          X += tip * (fin ? 1 : -1) * flex * 0.61;
          Y += tip * (0.56 * flex + (fin ? 1 : -1) * sign * follow * 0.96);
        }
        const bend = clamp((Z - 9) * 0.82, -19, 44);
        if (far) X -= smooth(f, 24, 43) * ref * (1 - ref) * (14 + 16 * smooth(h, 56, 76) * smooth(h, 95, 77));
        const yy = (Y - 75) * rp + pitch * bend;
        const xx = X * sign;
        // Projected XY and texture coordinates for both views.
        p[j] = D * 0.5 + (xx * rb - yy * bank);
        p[j + 1] = D * 0.5 + (3 + yy * rb + xx * bank);
        p[j + 2] = x;
        p[j + 3] = y;
        p[j + 4] = u;
        p[j + 5] = v;
        p[j + 6] = nodes[i + 7];
      }
      // Rasterize at pixel centers. Interpolate texture coordinates along
      // each scanline, sampling the sprite without blurring its pixel edges.
      for (let g = 0; g < tri.length; g += 3) {
        const i = tri[g] * 7,
          j = tri[g + 1] * 7,
          k = tri[g + 2] * 7;
        const ax = p[i],
          ay = p[i + 1],
          bx = p[j],
          by = p[j + 1],
          cx = p[k],
          cy = p[k + 1];
        const dx = bx - ax,
          dy = by - ay,
          ex = cx - ax,
          ey = cy - ay;
        const area = dx * ey - dy * ex;
        if (abs(area) < 1e-6 || (isBack && area * sign < 0)) continue;
        const x0 = max(0, ceil(min(ax, bx, cx) - 0.501)),
          x1 = min(D - 1, floor(max(ax, bx, cx) - 0.499));
        const y0 = max(0, ceil(min(ay, by, cy) - 0.501)),
          y1 = min(D - 1, floor(max(ay, by, cy) - 0.499));
        if (x0 > x1 || y0 > y1) continue;
        const ux = ey / area,
          uy = -ex / area,
          vx = -dy / area,
          vy = dx / area;
        for (let y = y0; y <= y1; y++) {
          let a = ux * (x0 + 0.5 - ax) + uy * (y + 0.5 - ay),
            b = vx * (x0 + 0.5 - ax) + vy * (y + 0.5 - ay);
          for (let x = x0, kd = y * D + x; x <= x1; x++, kd++, a += ux, b += vx) {
            const c = 1 - a - b;
            if (c < -0.00001 || a < -0.00001 || b < -0.00001) continue;
            const tx = c * p[i + 2] + a * p[j + 2] + b * p[k + 2],
              ty = c * p[i + 3] + a * p[j + 3] + b * p[k + 3];
            if (isTop || fin || farFin) {
              const r = c * p[i + 6] + a * p[j + 6] + b * p[k + 6];
              if (isTop) {
                const paint = painted(top, dorsal, ty, r);
                frame[kd] = crestMix ? tint(paint, painted(top, dorsal, ty, 1 - r), crestMix) : paint;
              } else if (fin) {
                frame[kd] = painted(close, flipper, ty, r);
              } else {
                const h = c * p[i + 5] + a * p[j + 5] + b * p[k + 5];
                const occlude = 0.035 + 0.28 * (1 - r) + 0.07 * clamp((h - 90) / 28);
                const cover = frame[kd] ? smooth(mag, occlude, occlude + 0.094) : 0;
                if (cover < 1) {
                  const paint = tint(
                    painted(close, flipper, h, r),
                    painted(back, hidden, ty, 1 - r),
                    finReveal,
                  );
                  frame[kd] = tint(paint, frame[kd], cover);
                }
              }
              continue;
            }
            let paint;
            if (far && mag < 0.89) {
              const sx = c * p[i + 4] + a * p[j + 4] + b * p[k + 4],
                sh = c * p[i + 5] + a * p[j + 5] + b * p[k + 5];
              let nx = sx,
                ny = sh,
                fx = tx,
                fy = ty,
                blend = reveal;
              // Register the two painted irises by the center of the pupil.
              // For the grin, follow distance along and across the lip instead
              // of blending two separate smiles at intermediate angles.
              if (reveal > 0 && sh > 51 && sh < 74 && sx > 72 && sx < 101) {
                const u = lerp((96 - sx) / 19, (tx - 118) / 13, reveal);
                const v = lerp((sh - 55) / 16, (ty - 54) / 12, reveal);
                const fit = smooth(sh, 51, 55) * smooth(sh, 74, 70) * smooth(sx, 72, 77) * smooth(sx, 101, 96);
                // The white of the eye is on opposite sides of the two views.
                // Sweep the blend across it, so the pupil stays dark mid-turn.
                const edge = clamp(u, 0.2, 0.8);
                blend = lerp(reveal, smooth(reveal, edge - 0.2, edge + 0.2), fit);
                const delta = clamp(u < centerEye ? u / centerEye : (1 - u) / (1 - centerEye));
                const left = u + delta * (irisLeft - centerEye);
                const right = u + delta * (irisRight - centerEye);
                nx = lerp(sx, 96 - 19 * left, fit);
                ny = lerp(sh, 55 + 16 * v, fit);
                fx = lerp(tx, 118 + 13 * right, fit);
                fy = lerp(ty, 54 + 12 * v, fit);
              } else if (reveal > 0 && sh >= 78 && sh < 101 && sx > 69) {
                const t = lerp((110 - sx) / 22, (tx - 110) / 10, reveal);
                const bend = clamp(t);
                const left = 90 - 8.15 * bend * bend,
                  right = 90 - 1.1 * bend * bend;
                const h = lerp(sh - left, ty - right, reveal);
                const fit =
                  smooth(sh, 78, 81) * smooth(sh, 99, 91) * smooth(t, 1.45, 1.035) * smooth(t, -0.1, 0.14);
                nx = lerp(sx, 110 - 22 * t, fit);
                ny = lerp(sh, left + h, fit);
                fx = lerp(tx, 110 + 10 * t, fit);
                fy = lerp(ty, right + h, fit);
                if (fy > 84 && fx > 118) fy = lerp(fy, ty, smooth(fx, 119, 124));
              }
              const alt = faceColor(nx, ny, false);
              let orig = faceColor(fx, fy, true);
              if (fy >= 80 && fy <= 102 && fx > 116 && reveal < 1) {
                const boundary = table(rim, fy);
                const inner = min(boundary - 4, fx);
                if (inner < fx) orig = tint(faceColor(inner, fy, true), orig, smooth(mag, 0.7, 0.89));
              }
              if (!orig && reveal > 0.89) continue;
              paint = tint(alt, orig, blend);
            } else if (far || map === "cheek") paint = faceColor(tx, ty, far);
            else paint = pixelAt(layer, tx, ty);
            if (paint) frame[kd] = paint;
          }
        }
      }
    }
    output.set(frame);
    for (let k = D + 1; k < frame.length - D - 1; k++) {
      if (!frame[k]) {
        if ((frame[k - 1] && frame[k + 1]) || (frame[k - D] && frame[k + D]))
          output[k] = frame[k - 1] || frame[k - D];
      } else if (edgeStrength && (!frame[k - 1] || !frame[k + 1] || !frame[k - D] || !frame[k + D]))
        output[k] = tint(frame[k], outline, edgeStrength);
    }
    return output;
  }
  return render;
}
