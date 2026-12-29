"""Create a new editable native project and retain the source asset notices."""
import argparse
import json
from pathlib import Path
import shutil

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("destination", type=Path)
parser.add_argument("title")
args = parser.parse_args()
source = Path(__file__).resolve().parent / "samples"
dest = args.destination
if dest.exists():
    parser.error("Destination already exists. Edit the restored project, or choose a new empty location.")
if not args.title.strip() or len(args.title) > 100:
    parser.error("Use a short display title")
shutil.copytree(source / "examples/starter", dest)
metadata = dest / "project.gbsproj"
project = json.loads(metadata.read_text())
project.update(name=args.title.strip(), author="Sammy")
metadata.write_text(json.dumps(project, indent=2) + "\n")
credits = dest / "credits"
credits.mkdir()
for name in ("LICENSE","THIRD_PARTY_NOTICES.md","licenses/GBVM-MIT.txt","licenses/GBDK-GPL-2.0-linking-exception.txt","examples/SAMPLE-PROVENANCE.json"):
    shutil.copyfile(source / name, credits / Path(name).name)
shutil.copytree(source / "examples/original-art", credits / "original-art")
(dest / "README.md").write_text(f"# {args.title.strip()}\n\n"
    "Open project.gbsproj in GB Studio 4.3.2 to edit this game. The initial room, character, font and UI are from the "
    "ModRetro Chromatic 1.0.35 original starter. Notices and editable pixel sources are in credits/.\n"
    "The upstream notices also describe hardware tools and examples outside this project.\n")
