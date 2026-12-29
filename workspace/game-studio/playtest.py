"""Play the exact cartridge using the same Binjgb core, replay and frames as review."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rom", type=Path)
    parser.add_argument("replay", type=Path)
    parser.add_argument("sheet", type=Path, help="PNG output outside the editable game tree")
    args = parser.parse_args()
    tools = Path(__file__).resolve().parent
    sys.path.insert(0, str(tools.parent / "packages"))
    from PIL import Image, ImageDraw

    with tempfile.TemporaryDirectory() as scratch:
        raw = Path(scratch) / "frames.rgba"
        command = [tools / "node", tools / "game-replay.cjs", tools, args.rom.resolve(), args.replay.resolve(), raw]
        run = subprocess.run(command, capture_output=True, text=True, timeout=45)
        if run.returncode:
            raise SystemExit(run.stderr.strip() or "The replay could not run")
        receipt = json.loads(run.stdout.strip().splitlines()[-1])
        images = raw.read_bytes()
        sheet = Image.new("RGB", (320 * len(receipt["samples"]), 310), "white")
        draw = ImageDraw.Draw(sheet)
        for i, sample in enumerate(receipt["samples"]):
            plane = 160 * 144 * 4
            image = Image.frombytes("RGBA", (160,144), images[i*plane:(i+1)*plane])
            sheet.paste(image.resize((320,288), Image.Resampling.NEAREST), (i*320,0))
            draw.text((i*320+5,292), f'Frame {sample["frame"]}   {" + ".join(sample["buttons"]) or "neutral"}', fill="black")
        args.sheet.parent.mkdir(parents=True, exist_ok=True)
        sheet.save(args.sheet, format="PNG")
        print(json.dumps(receipt))

if __name__ == "__main__":
    main()
