"""Regenerate the native Sammy Swims image atlas with Pillow."""
from pathlib import Path
import math
import random
import struct
import zlib

from PIL import Image, ImageDraw, ImageOps

ART = Path(__file__).resolve().parent
OUT = ART.parent / "main"
rng = random.Random(452)
sea = Image.new("RGB", (233, 233))
pen = ImageDraw.Draw(sea)
# Gradually darken the water, with soft shafts of sunlight from the surface.
for y in range(233):
    for x in range(233):
        depth = min(1, max(0, (y - 30) / 173))
        ray = max(0, math.cos((x + y * .43) / 11)) ** 8 * (1 - depth)
        sea.putpixel((x, y), (int(17 - 9 * depth + 5 * ray), int(104 - 65 * depth + 12 * ray),
                              int(119 - 62 * depth + 14 * ray)))

def kelp(x, bottom, height, color, direction):
    for i in range(height):
        stem = x + round(2 * math.sin(i / 8))
        pen.line((stem, bottom - i, stem + 1, bottom - i), fill=color)
        if i % 7 == 2:
            d = direction if i % 2 else -direction
            pen.polygon([(stem, bottom-i), (stem+5*d, bottom-i-4), (stem+5*d, bottom-i-8)], fill=color)

# Small, distant shoals, air bubbles, and silhouettes behind the playable reef.
for x, y in [(26,83), (136,72), (169,149)]:
    for dx, dy in [(0,0), (7,-3), (9,3), (16,0)]:
        pen.line((x+dx,y+dy,x+dx+3,y+dy),fill="#367485")
        pen.point((x+dx+4,y+dy-1),fill="#367485")
for i in range(36):
    x, y = rng.randrange(233), rng.randrange(44,184)
    r = rng.choice([1,1,2])
    pen.ellipse((x,y,x+2*r,y+2*r), outline="#397984")
    pen.point((x+1,y),fill="#5d9c9c")
for x in range(-4,244,4):
    top = int(184 + 5*math.sin(x/10) + 4*math.sin(x/23))
    pen.rectangle((x,top,x+3,206),fill="#164653")
for x in [7, 17, 24, 103, 110, 174, 183, 215, 225]:
    kelp(x,198,rng.randrange(16,37),"#19515a",1)
# The two bright edges mark the actual surface and sand collision planes.
pen.rectangle((0,0,232,30),fill="#123946")
for x in range(0,233,4):
    y = 29 + round(math.sin(x / 8))
    pen.rectangle((x,y,x+3,32),fill="#70c0b1")
    pen.line((x,33,x+3,33),fill="#39958e")
pen.rectangle((0,201,232,232),fill="#213e47")
for x in range(0,233,3):
    y = 201 + round(math.sin(x/10))
    pen.rectangle((x,y,x+2,y+1),fill="#e2bb81")
    pen.rectangle((x,y+2,x+2,y+4),fill="#9e7d61")
for i in range(100):
    x,y=rng.randrange(233),rng.randrange(207,233)
    pen.line((x,y,x+1,y),fill="#52605a")

def fish_strip():
    fish = Image.new("RGBA",(28,17))
    d = ImageDraw.Draw(fish)
    outline, flesh, light = "#673d49","#f18b5b","#ffd191"
    d.polygon([(18,7),(26,3),(26,13),(18,10)],fill=outline)
    d.polygon([(20,8),(25,5),(25,11)],fill=flesh)
    d.polygon([(1,8),(3,5),(7,4),(9,1),(13,3),(15,1),(17,4),(20,5),
               (21,10),(18,13),(15,14),(14,16),(11,14),(7,14),(4,12),(1,11)],fill=outline)
    d.ellipse((2,4,19,13),fill=flesh)
    d.rectangle((5,10,15,12),fill=light)
    d.rectangle((5,6,8,9),fill="#fff4d3")
    d.rectangle((5,7,6,8),fill="#223344")
    for x,y in [(10,5),(13,6),(16,5)]: d.point((x,y),fill=outline)
    d.line((13,9,15,10),fill=outline)
    strip = Image.new("RGBA",(32,119))
    for i in range(7):
        size = [(24,15), (28,17), (25,16)][i%3]
        schoolmate = fish.resize(size, Image.Resampling.NEAREST)
        strip.alpha_composite(schoolmate, ([0,4,2,6][i%4], 17*i+17-size[1]))
    return strip

def coral():
    img = Image.new("RGBA", (30,126))
    d = ImageDraw.Draw(img)
    # Draw the upright trunk and irregular side branches from tip to seabed.
    paths = [[(17,126),(16,95),(13,78),(15,56),(13,39),(17,24),(17,2)],
             [(16,23),(8,17),(8,10)], [(15,34),(24,26),(24,18)],
             [(13,43),(5,36),(5,27)], [(15,58),(22,53),(26,46),(26,39)],
             [(14,67),(8,60),(6,49)], [(13,77),(21,72),(22,64)],
             [(15,89),(4,80),(4,72)], [(16,103),(24,95),(25,84)],
             [(16,116),(8,106),(7,99)]]
    for path in paths:
        d.line(path, fill="#633b49", width=7)
        d.line(path, fill="#df7366", width=5)
        d.line([(x-1,y) for x,y in path], fill="#ffa875", width=2)
        x,y = path[-1]
        d.rectangle((x-2,y-1,x+2,y), fill="#ffe1a5")
    return img


from avatars import SKINS, sprite

bubble = Image.new("RGBA",(5,5))
d = ImageDraw.Draw(bubble)
d.ellipse((0,0,4,4),outline="#6cbabe")
d.point((1,0),fill="#d7f4d8")

def enlarge(img, scale):
    return img.resize((img.width * scale, img.height * scale), Image.Resampling.NEAREST)


def swimmer_poses(img):
    # Rotate offline in a fixed box so changing poses never moves the center.
    pose = Image.new("RGBA", (76, 64))
    body = enlarge(img, 2)
    pose.paste(body, ((pose.width-body.width)//2, (pose.height-body.height)//2))
    return [pose.rotate(angle, Image.Resampling.NEAREST) for angle in (10, 0, -10)] + [enlarge(img, 4)]


images = [("sea", enlarge(sea, 2)), ("shoal", enlarge(fish_strip(), 2)),
          ("coral", enlarge(coral(), 2)), ("bubble", enlarge(bubble, 2))]
for name in SKINS:
    idle = sprite(name)
    shark = ImageOps.contain(idle.crop(idle.getbbox()), (33, 29), Image.Resampling.NEAREST)
    images.extend((f"{name.replace('-', '_')}_{which}", pose) for which, pose in
                  zip(("up", "level", "down", "title"), swimmer_poses(shark)))

atlas = bytearray()
layouts = []
for name, img in images:
    while len(atlas) % 4:
        atlas.append(0)
    offset = len(atlas)
    for r, g, b in img.convert("RGB").get_flattened_data():
        atlas.extend(struct.pack("<H", (r >> 3) << 11 | (g >> 2) << 5 | b >> 3))
    masked = img.mode == "RGBA"
    if masked:
        atlas.extend(img.getchannel("A").tobytes())
    layouts.append(f"    [ART_{name.upper()}] = {{ {offset}, {img.width}, {img.height}, "
                   f"LV_COLOR_FORMAT_RGB565{'A8' if masked else ''} }},")
packed = zlib.compress(atlas, 9)
(OUT / "swims.atlas").write_bytes(packed)
(OUT / "swims_art.h").write_text("\n".join([
    "// Generated by firmware/art/pack_swims.py. Offsets refer to the inflated atlas.",
    'extern const uint8_t swims_atlas[] asm("_binary_swims_atlas_start");',
    f"enum {{ ART_RAW_BYTES = {len(atlas)}, ART_PACKED_BYTES = {len(packed)} }};",
    "enum swims_art { " + ", ".join("ART_" + name.upper() for name, _ in images) + ", ART_COUNT };",
    "static const struct { uint32_t offset; uint16_t w, h; lv_color_format_t format; } art_layout[ART_COUNT] = {",
    *layouts, "};",
    "static const enum swims_art swimmer_art[][4] = {",
    *["    [AVATAR_" + name.upper().replace("-", "_") + "] = { " +
      ", ".join("ART_" + name.upper().replace("-", "_") + "_" + pose for pose in ("UP","LEVEL","DOWN","TITLE")) +
      " }," for name in SKINS], "};", "",
]))
