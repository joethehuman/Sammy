// Build the credential-free guest toolchain for both supported CPUs.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { prepareGamePackages } from "./build-game-packages.mjs";
import { unzipSync, zipSync } from "fflate";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const architectures = ["x86_64", "aarch64"];
const directory = "workspace/bundles";
const manifestPath = directory + "/inputs.json";
const guestPaths = ["workspace/run.py", "workspace/workbook.py", "workspace/checkpoint.py"];
const inputPaths = [
  ...guestPaths,
  "workspace/wheels.json",
  "scripts/build-computer-bundles.mjs",
  "pnpm-lock.yaml",
];
const inputs = new Map(await Promise.all(inputPaths.map(async (path) => [path, await readFile(path)])));
const inputKey = digest(JSON.stringify(Array.from(inputs, ([path, bytes]) => [path, digest(bytes)])));

async function verifiedCache() {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.inputKey !== inputKey) return false;
    const checks = await Promise.all(
      architectures.map(async (arch) => {
        const archive = await readFile(directory + "/" + arch + ".zip");
        return digest(archive) === manifest.archives?.[arch];
      }),
    );
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

async function writeAtomic(path, bytes) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, bytes, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

await prepareGamePackages();

if (process.argv.includes("--reuse") && (await verifiedCache())) {
  console.log("Reusing verified computer bundles");
} else {
  await build();
}

async function build() {
  const wheels = JSON.parse(inputs.get("workspace/wheels.json").toString("utf8"));
  const packages = await Promise.all(
    wheels.map(async (wheel) => {
      const response = await fetch(wheel.url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error("Unavailable pinned wheel: " + wheel.name);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (digest(bytes) !== wheel.sha256) throw new Error("Wheel checksum mismatch");
      return { arch: wheel.arch, files: unzipSync(bytes) };
    }),
  );
  await mkdir(directory, { recursive: true });
  const archives = {};
  for (const arch of architectures) {
    const entries = {};
    for (const pkg of packages.filter((pkg) => pkg.arch === "any" || pkg.arch === arch)) {
      for (const [path, data] of Object.entries(pkg.files)) {
        if (!path.endsWith("/")) entries["packages/" + path] = data;
      }
    }
    for (const path of guestPaths) entries[path.slice("workspace/".length)] = inputs.get(path);
    // ZIP stores local DOS time. Use the same local date on every builder.
    const bytes = zipSync(entries, { level: 4, mtime: new Date(2020, 0, 1, 12) });
    await writeAtomic(directory + "/" + arch + ".zip", bytes);
    archives[arch] = digest(bytes);
    console.log("Prepared", arch, archives[arch]);
  }
  await writeAtomic(manifestPath, JSON.stringify({ inputKey, archives }) + "\n");
}
