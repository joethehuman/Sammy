// Fetch only the reviewed source blobs. Upstream repository archives also
// contain demo music, save states, editor assets and unrelated examples.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";

export function sourceFile(name, path) {
  if (path === "LICENSE") return true;
  if (name === "studio") {
    return (
      path === "appData/engine/engine.json" ||
      /^buildTools\/linux-(arm64|x64)\/tools_version$/.test(path) ||
      /^src\/lang\/(encodings\/)?[\w.-]+\.json$/.test(path) ||
      /^src\/lib\/events\/[\w.-]+\.js$/.test(path)
    );
  }
  if (name === "engine") {
    return (
      /^(include|src)\/[\w/.-]+\.(h|c|i|s)$/.test(path) ||
      /^lib\/(gbt_player|hUGEDriver)\.lib$/.test(path) ||
      /^third-party\/(GBT_PLAYER|HUGE_TRACKER)\/[\w/.-]+\.(s|asm|h|inc|py)$/.test(path) ||
      /^(Makefile(\.common)?|readme\.md|utils\/[\w.-]+\.py)$/.test(path)
    );
  }
  return false;
}

export function sourceBundle(name, pin, files) {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    !files.LICENSE ||
    entries.some(
      ([path, id]) => path.split("/").includes("..") || !sourceFile(name, path) || !/^[a-f0-9]{40}$/.test(id),
    )
  ) {
    throw new Error("Unexpected game source manifest: " + name);
  }
  const folder = mkdtempSync(join(tmpdir(), "sammy-sources-"));
  try {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    // Never inherit a caller's worktree, index or object database.
    for (const key of [
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_WORK_TREE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ])
      delete env[key];
    const git = (args, input) =>
      execFileSync("git", args, { cwd: folder, env, input, maxBuffer: 12 * 1024 * 1024 });
    git(["init", "--bare", "--quiet"]);
    const ids = entries.map(([, id]) => id);
    git(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--stdin",
        "https://github.com/" + pin.repository + ".git",
      ],
      [...new Set(ids)].join("\n") + "\n",
    );
    const blocks = git(["cat-file", "--batch"], ids.join("\n") + "\n");
    const selected = {};
    let offset = 0;
    for (const [path, id] of entries) {
      const end = blocks.indexOf(10, offset);
      const [object, type, length] = blocks.toString("ascii", offset, end).split(" ");
      if (end < 0 || object !== id || type !== "blob" || !/^\d+$/.test(length))
        throw new Error("Invalid game source object for " + path);
      offset = end + 1 + Number(length);
      if (blocks[offset] !== 10) throw new Error("Incomplete game source data for " + path);
      selected[path] = blocks.subarray(end + 1, offset++);
    }
    if (offset !== blocks.length) throw new Error("Unexpected game source data");
    // fflate writes local DOS time fields. A local date keeps the bytes stable across zones.
    return zipSync(selected, { level: 0, mtime: new Date(2020, 0, 1, 12) });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
