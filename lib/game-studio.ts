import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { zipSync } from "fflate";
import pins from "../workspace/game-studio/upstream.json";
import vendor from "../workspace/game-studio/vendor.json";
import { sandboxExec, uploadFile } from "./workspace-sandbox";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const localPaths: Record<string, string> = {
  cli: "workspace/game-studio/vendor/gb-studio-cli-4.3.2.tgz",
  samples: "workspace/game-studio/vendor/modretro-samples-1.0.35.tgz",
  "install.py": "workspace/game-studio/install.py",
  "build.py": "workspace/game-studio/build.py",
  "song.cjs": "workspace/game-studio/song.cjs",
  "new-game.py": "workspace/game-studio/new-game.py",
  "AUTHORING.md": "workspace/game-studio/AUTHORING.md",
  "playtest.py": "workspace/game-studio/playtest.py",
  "game-replay.cjs": "workspace/game-replay.cjs",
};
for (const name of [
  "binjgb.js",
  "binjgb.wasm",
  "BINJGB-LICENSE.txt",
  "BINJGB-LICENSE.md",
  "GB-STUDIO-LICENSE.txt",
]) {
  localPaths[name] = "public/game-boy/" + name;
}

async function localTools() {
  const files = Object.fromEntries(
    await Promise.all(
      Object.entries(localPaths).map(async ([name, path]) => [name, await readFile(path)] as const),
    ),
  );
  const hashes = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha(bytes)]));
  for (const [name, path] of Object.entries(localPaths)) {
    if (Object.hasOwn(vendor, path) && vendor[path as keyof typeof vendor] !== hashes[name]) {
      throw new Error("Changed game input: " + path);
    }
  }
  // ZIP stores local DOS time. A fixed local date makes the bytes independent of TZ.
  return { zip: Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1, 12) })), hashes };
}
let cached: Awaited<ReturnType<typeof localTools>> | undefined;

// Called only for cartridge work. A normal project computer never receives the game SDK.
export async function prepareGameStudio(session: string) {
  const local = (cached ??= await localTools());
  const version = sha(JSON.stringify([pins, local.hashes]));
  const probe = await sandboxExec(session, [
    "python3",
    "-I",
    "-c",
    [
      "import pathlib,platform",
      "mark=pathlib.Path('/workspace/game-studio/version')",
      "print(platform.machine(),mark.read_text() if mark.is_file() else '-')",
    ].join("\n"),
  ]);
  const [arch, existing] = probe.stdout.trim().split(" ");
  if (probe.code || (arch !== "x86_64" && arch !== "aarch64"))
    throw new Error("Unsupported game computer architecture");
  // A surviving, previously provisioned computer keeps the tools its accepted run
  // started with, including when an app release updates the studio between turns.
  if (/^[a-f0-9]{64}$/.test(existing ?? "")) return;
  const architecture = arch === "x86_64" ? "linux-x64" : "linux-arm64";
  const remote = "gbc-stage-" + randomUUID();
  const staging = "/workspace/" + remote;
  const created = await sandboxExec(session, ["mkdir", "-m", "700", staging]);
  if (created.code) throw new Error("Could not prepare private game staging directory");
  const packages = { studio: "studio", engine: "engine", gbdk: `gbdk-${arch}`, node: `node-${arch}` } as const;
  const inventory: Record<string, string> = { ...local.hashes };
  try {
    for (const [target, name] of Object.entries(packages)) {
      const expected = pins[name].sha256;
      const bytes = await readFile("workspace/bundles/game-studio/" + name);
      if (sha(bytes) !== expected) throw new Error("Game toolchain release file failed verification: " + name);
      await uploadFile(session, remote + "/" + target, bytes);
      inventory[target] = expected;
    }
    await uploadFile(session, remote + "/local.zip", local.zip);
    // This ZIP is Sammy's own helper code. The following installer independently
    // checks every local file and upstream archive before moving anything into place.
    const install = await sandboxExec(
      session,
      [
        "python3",
        "-I",
        "-c",
        [
          "import hashlib,os,pathlib,sys,zipfile",
          "stage=pathlib.Path(sys.argv[1]); z=stage/'local.zip'",
          "with z.open('rb') as f:",
          " if hashlib.file_digest(f,'sha256').hexdigest()!=sys.argv[2]: raise ValueError('Corrupt game utilities')",
          "with zipfile.ZipFile(z) as package: package.extractall(stage)",
          "os.execv(sys.executable,[sys.executable,'-I',str(stage/'install.py'),str(stage),'/workspace/game-studio',*sys.argv[3:]])",
        ].join("\n"),
        staging,
        sha(local.zip),
        architecture,
        JSON.stringify(inventory),
        version,
      ],
      1800,
      90,
    );
    if (install.code) throw new Error("Game compiler installation failed: " + install.stderr);
  } finally {
    await sandboxExec(session, ["rm", "-rf", "--", staging]).catch(() => undefined);
  }
}
