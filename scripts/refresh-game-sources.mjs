// Maintainer path only. Report a drift without writing unless --write was requested.
import { readFile, writeFile } from "node:fs/promises";
import { digest, sourceBundle, sourceFile } from "./game-sources.mjs";

const directory = "workspace/game-studio/";
const packages = JSON.parse(await readFile(directory + "upstream.json", "utf8"));
const manifest = {};
for (const name of ["studio", "engine"]) {
  const pin = packages[name];
  const url = "https://api.github.com/repos/" + pin.repository + "/git/trees/" + pin.commit + "?recursive=1";
  const reply = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (!reply.ok) throw new Error("Could not read game source tree for " + name + " (" + reply.status + ")");
  const tree = await reply.json();
  if (tree.truncated || tree.sha !== pin.commit) throw new Error("Incomplete or mismatched source tree");
  if (
    name === "studio" &&
    !tree.tree.some(
      (item) =>
        item.path === "appData/engine/gbvm" && item.type === "commit" && item.sha === packages.engine.commit,
    )
  )
    throw new Error("GBVM commit differs from the selected Studio submodule");
  manifest[name] = Object.fromEntries(
    tree.tree
      .filter((item) => item.type === "blob" && item.mode.startsWith("100") && sourceFile(name, item.path))
      .map((item) => [item.path, item.sha]),
  );
  pin.sha256 = digest(sourceBundle(name, pin, manifest[name]));
  console.log(name, Object.keys(manifest[name]).length, "files", pin.sha256);
}

for (const [file, content] of [
  ["source-files.json", manifest],
  ["upstream.json", packages],
]) {
  const value = JSON.stringify(content, null, 2) + "\n";
  if (process.argv.includes("--write")) await writeFile(directory + file, value);
  else if (value !== (await readFile(directory + file, "utf8")))
    throw new Error("Game source drift in " + file);
}
