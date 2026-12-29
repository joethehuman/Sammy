"""Shared source sprites in stable firmware/NVS order. Blue and pink keep their IDs."""
from pathlib import Path
from PIL import Image

SKINS = ("blue", "pink", "green", "robot", "punk", "x-ray", "pony")
ROOT = Path(__file__).resolve().parents[2] / "public" / "avatars"


def sprite(name):
    return Image.open(ROOT / f"reef-{name}.png").convert("RGBA")
