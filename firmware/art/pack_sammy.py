"""Build the flash-resident sprite atlas. Run with Python 3 and Pillow after an art edit."""
from pathlib import Path
import struct

from PIL import Image

ART = Path(__file__).resolve().parent
OUT = ART.parent / "main"
idle = Image.open(ART / "idle.png").convert("RGBA")
talk = Image.open(ART / "speak.png").convert("RGBA")
assert idle.size == talk.size == (144, 144)

from avatars import SKINS, sprite
import zlib


def pack_skin(name):
    source = sprite(name)
    assert source.size == idle.size and source.getchannel("A").tobytes() == idle.getchannel("A").tobytes()
    # Only the mouth cavity changes between the two master poses.
    speaking = source.copy()
    for y in range(79, 100):
        for x in range(86, 126):
            if talk.getpixel((x, y)) != idle.getpixel((x, y)):
                speaking.putpixel((x, y), talk.getpixel((x, y)))
    sheet = Image.new("RGB", (288, 144), (9, 22, 32))
    for x, frame in [(0, source), (144, speaking)]:
        sheet.paste(frame, (x, 0), frame)
    colors = sorted(set(sheet.get_flattened_data()))
    assert len(colors) <= 256
    lookup = {color: index for index, color in enumerate(colors)}
    indexed = Image.frombytes("P", sheet.size, bytes(lookup[c] for c in sheet.get_flattened_data()))
    rest = indexed.crop((0, 0, 144, 144))
    opened = indexed.crop((144, 0, 288, 144))
    rgb565 = [(r >> 3) << 11 | (g >> 2) << 5 | b >> 3 for r, g, b in colors]
    atlas = bytearray(struct.pack("<256H", *(rgb565 + [0] * (256 - len(colors)))))
    atlas.extend(rest.tobytes())
    regions = []

    def region(name, box, frames):
        offset = len(atlas)
        for frame in frames:
            atlas.extend(frame.crop(box).tobytes())
        x, y, right, bottom = box
        regions.append((name, x, y, right-x, bottom-y, len(frames), offset))


    def mouths():
        # For each column compress the actual painted mouth cavity around its upper lip.
        # The blue snout and cheek hinge keep exactly the resting registration.
        frames = [rest.copy() for _ in range(9)]
        for x in range(88, 125):
            rows = []
            for y in range(80, 99):
                r, g, b = talk.getpixel((x, y))[:3]
                if r > g * 1.25 and r > b and g < 180:
                    rows.append(y)
            if not rows:
                continue
            top, bottom = min(rows), max(rows)
            for step in range(1, 9):
                height = 1 + round((bottom-top)*step/8)
                for dy in range(height):
                    source_y = top + round(dy*(bottom-top)/max(1, height-1))
                    frames[step].putpixel((x, top+dy), opened.getpixel((x, source_y)))
        frames[-1] = opened
        return frames


    region("JAW", (86, 79, 126, 100), mouths())


    # Inclusive spans in the refined face. The freckles, snout and far head outline
    # sit immediately beside the eyes, so only the painted eye pixels should move.
    def eye_columns(first_row, spans):
        columns = {}
        for y, (left, right) in enumerate(spans, first_row):
            for x in range(left, right + 1):
                columns.setdefault(x, []).append(y)
        return columns


    near_eye = eye_columns(55, [
        (81, 90), (80, 90), (79, 91), (78, 92), (77, 94), (77, 94),
        *[(77, 95)] * 9, (77, 96), (92, 96),
    ])
    far_eye = eye_columns(54, [
        (121, 127), (120, 128), (119, 128), (119, 129), *[(118, 130)] * 8,
    ])


    def paint_brow(frame, offset):
        if not offset:
            return
        for x in range(76, 93):
            last = 55 if x < 81 else 52
            rows = [y for y in range(47, last + 1) if max(idle.getpixel((x, y))[:3]) < 110]
            if rows:
                background_y = rows[-1] + 1 if offset < 0 else rows[0] - 1
                for y in rows:
                    frame.putpixel((x, y), rest.getpixel((x, background_y)))
                for y in rows:
                    frame.putpixel((x, y + offset), rest.getpixel((x, y)))


    def paint_lid(frame, columns, level, skin):
        if not level:
            return
        ink = rest.getpixel((89, 67))
        for x, rows in columns.items():
            top, bottom = rows[0], rows[-1]
            side = 2 * (x - min(columns)) / (max(columns) - min(columns)) - 1
            closed = bottom - round((bottom - top) * .16 * (1 - side * side))
            lash = top + round((closed - top) * level / 4)
            for y in rows:
                if y <= lash or level == 4:
                    frame.putpixel((x, y), ink if y == lash else skin)


    def eyes():
        frames = []
        for brow in (-1, 0, 1):
            for blink in range(5):
                frame = rest.copy()
                paint_brow(frame, brow)
                paint_lid(frame, near_eye, blink, rest.getpixel((74, 65)))
                paint_lid(frame, far_eye, blink, rest.getpixel((115, 62)))
                frames.append(frame)
        return frames


    region("FACE", (74, 43, 133, 74), eyes())


    def flex(name, box, displacement):
        x0,y0,x1,y1 = box
        frames = []
        for phase in range(-3,4):
            f = rest.copy()
            for y in range(y0,y1):
                for x in range(x0,x1):
                    dx,dy = displacement(x,y)
                    sx,sy = round(x-phase*dx),round(y-phase*dy)
                    f.putpixel((x,y),rest.getpixel((max(0,min(143,sx)), max(0,min(143,sy)))))
            frames.append(f)
        region(name, box, frames)


    clamp = lambda v: min(1,max(0,v))
    flex("TAIL", (0,39,28,108), lambda x,y: (.6*clamp((27-x)/20), 1.3*clamp((27-x)/22)))
    flex("NEAR_FIN", (26,91,79,130), lambda x,y: (.9*clamp((y-99)/23), .65*clamp((y-99)/23)))
    flex("FAR_FIN", (88,101,130,130), lambda x,y: (-.7*clamp((y-103)/20), .6*clamp((y-103)/20)))
    flex("DORSAL", (39,16,84,44), lambda x,y: (.6*clamp((43-y)/21), 0))

    return atlas, regions


packed = bytearray()
blocks = []
for skin in SKINS:
    atlas, regions = pack_skin(skin)
    encoded = zlib.compress(atlas, 9)
    blocks.append((len(packed), len(encoded)))
    packed.extend(encoded)

(OUT / "sammy.atlas").write_bytes(packed)
lines = ["// Generated by art/pack_sammy.py. Rectangles use 144 x 144 sprite coordinates.",
         "enum sammy_part { " + ", ".join(r[0] for r in regions) + ", SAMMY_PARTS };",
         "static const struct sammy_region { unsigned char x, y, w, h, frames; unsigned offset; }",
         "regions[SAMMY_PARTS] = {"]
for name,x,y,w,h,n,offset in regions:
    lines.append(f"    [{name}] = {{ {x}, {y}, {w}, {h}, {n}, {offset} }},")
(OUT / "sammy_regions.h").write_text("\n".join(lines+["};", f"enum {{ SAMMY_ATLAS_BYTES = {len(atlas)} }};",
    "static const struct { unsigned offset, length; } sammy_blocks[] = {",
    *[f"    [AVATAR_{name.upper().replace(chr(45), chr(95))}] = {{ {offset}, {length} }}," for name, (offset,length) in zip(SKINS,blocks)], "};", ""]))
print(f"{len(atlas):,} bytes")
