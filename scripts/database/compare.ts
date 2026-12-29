// Compare local, schema-only pg_dump files. Preserve owners, ACLs and all SQL.
// Omit dump-only random guard tokens and standalone comments, including version banners.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function normalized(sql: string) {
  return sql
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^\s*--/.test(line) && !/^\\(?:un)?restrict /.test(line))
    .join("\n");
}

export function fingerprint(sql: string) {
  return createHash("sha256").update(normalized(sql)).digest("hex");
}

export function compareSchemas(left: string, right: string) {
  const a = normalized(left).split("\n"),
    b = normalized(right).split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i])
      throw new Error(
        "Schema difference at normalized line " + (i + 1) + ". Inspect both schema-only dumps locally.",
      );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 2) throw new Error("Pass two local schema-only pg_dump paths.");
  const [control, candidate] = args.map((file) => readFileSync(file, "utf8"));
  compareSchemas(control, candidate);
  console.log("Matching schema", fingerprint(candidate));
}
