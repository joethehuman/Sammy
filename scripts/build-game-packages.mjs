// Stage only pinned tools on the worker. Isolated game computers need no downloads.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { digest, sourceBundle } from "./game-sources.mjs";

const manifest = (name) => readFile("workspace/game-studio/" + name + ".json", "utf8").then(JSON.parse);

export async function verifyGameFiles() {
  const pins = await manifest("vendor");
  for (const [path, hash] of Object.entries(pins)) {
    if (digest(await readFile(path)) !== hash) throw new Error("Changed game input: " + path);
  }
}

export async function prepareGamePackages() {
  await verifyGameFiles();
  const packages = await manifest("upstream");
  const sources = await manifest("source-files");
  const directory = "workspace/bundles/game-studio";
  await mkdir(directory, { recursive: true });
  await Promise.all(
    Object.entries(packages).map(async ([name, pin]) => {
      const path = directory + "/" + name;
      const existing = await readFile(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing && digest(existing) === pin.sha256) return;
      let bytes;
      if (pin.repository) {
        bytes = sourceBundle(name, pin, sources[name]);
      } else {
        const response = await fetch(pin.url, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok) throw new Error("Could not acquire pinned game tool " + name);
        bytes = new Uint8Array(await response.arrayBuffer());
      }
      if (digest(bytes) !== pin.sha256) throw new Error("Game tool checksum mismatch: " + name);
      const temp = path + "." + randomUUID();
      try {
        await writeFile(temp, bytes, { flag: "wx" });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    }),
  );
}
