type Target = { x: number; y: number; weight: number };
type Spring = { x: number; v: number };
export type Motion = ReturnType<ReturnType<typeof swimRig>["step"]>;

export function swimRig() {
  const { abs, max, round, sin, exp, PI, tanh } = Math;
  const clamp = (x: number, a = -1, b = 1) => (x < a ? a : x > b ? b : x);
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  const angle = { x: 1, v: 0 },
    pitch = { x: 0, v: 0 },
    roll = { x: 0, v: 0 };
  const attention = { x: 0, v: 0 },
    gaze = { x: 1, v: 0 };
  let clock = 0,
    lastBeat = -2,
    lastSmile = -2,
    nextBlink = 3.2,
    engaged = false,
    rest = 1,
    side = 1;
  function track(b: Spring, x: number, k: number, d: number, dt: number, limit = Infinity) {
    const a = k * k * (x - b.x) - 2 * d * k * b.v;
    b.v = clamp(b.v + a * dt, -limit, limit);
    b.x += b.v * dt;
  }
  function step(seconds: number, target: Target | null, smile = false) {
    // Keep time between idle blinks, but never integrate a long pause as motion.
    clock += seconds;
    seconds = Math.min(seconds, 0.05);
    const weight = target?.weight || 0,
      x = target?.x || 0,
      y = target?.y || 0;
    if ((weight > 0.63 && !engaged && clock - lastBeat > 1.15) || smile) lastBeat = clock;
    if (smile) lastSmile = clock;
    if (weight > 0.63) engaged = true;
    if (weight < 0.14) engaged = false;
    if (weight > 0.98 && abs(x) > 0.19) side = x < 0 ? -1 : 1;
    const stroke = clock - lastBeat,
      t = clock - lastSmile;
    const kick = sin(17.3 * stroke) * exp(-4.8 * stroke);
    const aim = sin(PI * 0.5 * clamp(x / (1 + 0.38 * abs(y))));
    const height = tanh((y * 1.94) / (1 + abs(x) * 0.29));
    const yaw = mix(side, aim, weight),
      nod = weight * height * (y > 0 ? 0.232 : 0.205);
    // One bearing for every attachment. Only the gaze leads and the very
    // tips of the fins flex. Integrate at small, bounded intervals at any Hz.
    const steps = max(1, Math.ceil(seconds * 240)),
      dt = seconds / steps;
    for (let i = 0; i < steps; i++) {
      track(attention, weight, 15, 0.96, dt);
      track(gaze, yaw, 28, 0.96, dt, 7.2);
      track(angle, yaw, 15.1, 0.937, dt, 4.55);
      track(pitch, nod - 0.045 * kick, 15, 0.925, dt, 1.14);
      track(roll, 0.006 * angle.v + pitch.x * angle.x * 0.29 - 0.056 * kick, 15, 0.91, dt);
    }
    rest = weight || smile ? 0 : rest + seconds;
    const still = rest > 0.95 && stroke > 0.9;
    const turn = still ? side : clamp(angle.x);
    const active = still ? 0 : clamp(attention.x, 0, 1);
    // Keep the handheld blink, brow and smile. Flex the free edges on the
    // continuous swim cycle so the artwork never skips a whole fin pose.
    const cycle = (clock * PI) / 1.8;
    const blinkMs = round((clock - nextBlink) * 1000);
    const lid =
      blinkMs < 0 || blinkMs >= 200
        ? 0
        : blinkMs < 80
          ? 1 + Math.floor(blinkMs / 20)
          : Math.ceil((200 - blinkMs) / 30);
    if (blinkMs >= 200) nextBlink = clock + 2.6 + (round(clock * 1000) % 2101) / 1000;
    const brow = active > 0.55 || stroke < 0.5 ? 0 : 1;
    const state = { faceFrame: brow * 5 + lid, jawFrame: t < 0.61 ? round(6 * sin((PI * t) / 0.61) ** 2) : 0 };
    const swim = active * 0.83 * sin(cycle);
    const beat = still ? 0 : swim + 1.95 * kick;
    const sign = turn < 0 ? -1 : 1;
    const pose = {
      turn,
      nod: still ? 0 : pitch.x,
      roll: still ? 0 : roll.x,
      flex: beat,
      follow: still ? 0 : clamp(angle.v * 0.18),
      look: still ? 0 : sign * clamp(-2 * (1 - abs(turn)) + 1.32 * (gaze.x - turn) * sign, -3, 0),
      up: still ? 0 : clamp(pitch.x * 6.2),
    };
    // Carry a little of the nod through the whole silhouette. At chat size
    // this moves Sammy about one pixel either way without a second spring.
    const lift = active * pitch.x * 14;
    return {
      pose,
      state,
      x: active * turn * 1.35,
      y: lift - kick * 1.38,
      scale: 1 + active * 0.023 + kick * 0.017,
      still,
      active,
      sleep: still && !lid ? Math.max(0, nextBlink - clock) : 0,
    };
  }
  return { step };
}
export function nearby(dx: number, dy: number, radius: number) {
  if (radius <= 0) return null;
  const d = Math.hypot(dx, dy),
    extra = Math.max(86, radius * 0.93);
  const fall = Math.max(0, Math.min(1, (d - radius - extra * 0.48) / (extra * 0.68)));
  const weight = 1 - fall * fall * (3 - 2 * fall);
  if (!weight) return null;
  return { x: dx / radius, y: dy / radius, weight };
}
