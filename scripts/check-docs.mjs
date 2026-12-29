// Local, deterministic checks only. Never open links or run code from a document.
import { groups, suites, fixtureFile } from "./test-index.mjs";
import { readFileSync, readdirSync } from "node:fs";
import { posix as path } from "node:path";
import { fileURLToPath } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";

const root = fileURLToPath(new URL("..", import.meta.url));
const scripts = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts;
const ignored = new Set([
  ".git",
  "node_modules",
  ".next",
  ".pnpm-store",
  ".venv",
  "coverage",
  "workspace/bundles",
  "firmware/build",
  "firmware/managed_components",
  "backups",
  "captures",
  "records",
]);
const paths = new Set(["."]);
const documents = new Map();
function scan(directory) {
  for (const file of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const name = path.join(directory, file.name);
    if (ignored.has(name) || ignored.has(file.name) || file.isSymbolicLink()) continue;
    paths.add(name);
    if (file.isDirectory()) scan(name);
    else if (file.isFile() && name.endsWith(".md") && !name.startsWith("public/"))
      documents.set(name, fromMarkdown(readFileSync(path.join(root, name), "utf8")));
  }
}
scan(".");

function* walk(node) {
  yield node;
  for (const child of node.children ?? []) yield* walk(child);
}
function anchors(doc) {
  const names = new Set();
  for (const node of walk(doc)) {
    if (node.type !== "heading") continue;
    const name = Array.from(walk(node), (n) => n.value ?? n.alt ?? "")
      .join("")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "")
      .replace(/ /g, "-");
    let unique = name;
    for (let i = 1; names.has(unique); i++) unique = name + "-" + i;
    names.add(unique);
  }
  return names;
}
const headings = new Map(Array.from(documents, ([file, doc]) => [file, anchors(doc)]));
let failures = 0,
  links = 0,
  commands = 0;
for (const [file, doc] of documents) {
  for (const node of walk(doc)) {
    const issue = (message) => {
      failures++;
      console.error(`${file}:${node.position?.start.line}: ${message}`);
    };
    const targets = [];
    if (["link", "image", "definition"].includes(node.type)) targets.push(node.url);
    if (node.type === "html") {
      for (const match of node.value.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi))
        targets.push(match[1]);
    }
    for (const url of targets) {
      if (/^(?:https?:\/\/|mailto:)/i.test(url)) continue;
      links++;
      if (!url || /^(?:\/|[a-z][a-z+.-]*:)/i.test(url)) {
        issue("Use a relative path or a web URL: " + url);
        continue;
      }
      try {
        const [address, fragment] = url.split("#");
        const relative = decodeURIComponent(address.split("?")[0]);
        const target = relative ? path.join(path.dirname(file), relative).replace(/\/$/, "") : file;
        if (!paths.has(target)) issue("Missing local target " + url);
        else if (fragment && headings.has(target) && !headings.get(target).has(decodeURIComponent(fragment)))
          issue("Unknown heading " + url);
      } catch {
        issue("Invalid link encoding");
      }
    }
    const shell = node.type === "code" && ["sh", "bash", "shell", "zsh"].includes(node.lang);
    if (!shell && node.type !== "inlineCode") continue;
    for (const [, kind, list] of node.value.matchAll(
      /\bpnpm (?:run )?check:(database|offline)\b([^\n;&|]*)/g,
    )) {
      for (const flag of list.trim().split(/\s+/).filter(Boolean)) {
        if (kind === "database" ? !suites.has(flag) : flag !== "--list" && !groups.has(flag))
          issue("Unknown " + kind + " check " + flag);
      }
    }
    for (const match of node.value.matchAll(/(?:^|[\s&|])pnpm\s+(?:run\s+)?([a-z][a-z0-9:-]*)/gm)) {
      const name = match[1];
      if (["setup", "install", "run", "exec", "dlx", "store"].includes(name) && !match[0].includes("run "))
        continue;
      commands++;
      if (!Object.hasOwn(scripts, name)) issue("Unknown pnpm script " + name);
    }
  }
}
for (const [flag, names] of suites) {
  for (const name of names) {
    const file = "scripts/" + fixtureFile(name);
    if (!paths.has(file)) {
      console.error("Missing " + flag + " fixture: " + file);
      failures++;
    }
  }
}
if (failures) process.exitCode = 1;
else
  console.log(
    `Verified ${links} local links and ${commands} script references in ${documents.size} documents.`,
  );
