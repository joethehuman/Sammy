// Select an explicit subject. A newly added test must have a home, but
// listing the index should work without a database or provider account.
import { groups } from "./test-index.mjs";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
function discover(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules" && full !== join(root, "workspace", "bundles"))
      return discover(full);
    if (entry.isFile() && /\.test\.[cm]?[jt]sx?$/.test(entry.name))
      return [relative(root, full).split(sep).join("/")];
    return [];
  });
}

const tests = new Set(
  ["app", "components", "lib", "server", "scripts", "workspace"].flatMap((dir) => discover(join(root, dir))),
);
for (const files of groups.values()) {
  for (const file of files) {
    if (!tests.delete(file)) throw new Error("Missing or duplicate entry in the offline index: " + file);
  }
}
if (tests.size) throw new Error("Add a subject in scripts/test-index.mjs for " + [...tests].join(", "));

const selected = new Set(process.argv.slice(2));
if (!selected.size || (selected.size === 1 && selected.has("--list"))) {
  console.log("Choose one or more subjects, for example pnpm run check:offline household prompts");
  for (const [name, paths] of groups) console.log(name.padEnd(12), paths.length, paths.join(" "));
} else {
  for (const name of selected) {
    if (!groups.has(name)) throw new Error("Unknown test subject. Use pnpm run check:offline --list.");
  }
  const files = [...selected].flatMap((name) => groups.get(name));
  const result = spawnSync(
    process.execPath,
    ["--import", "./scripts/fixtures/reject-unmocked-fetch.cjs", "--import", "tsx", "--test", ...files],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMPDIR: process.env.TMPDIR,
        LANG: "C",
        TZ: "UTC",
        NODE_ENV: "test",
        NEXT_TELEMETRY_DISABLED: "1",
      },
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
