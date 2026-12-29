import { randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";

import { downloadFile, sandboxExec, uploadFile } from "./workspace-sandbox";

const maxArchiveBytes = 12 * 1024 * 1024 + 128 * 1024;
const guest = [
  "setpriv",
  "--reuid=65534",
  "--regid=65534",
  "--clear-groups",
  "--no-new-privs",
  "python3",
  "-I",
  "/workspace/checkpoint.py",
];

export type CheckpointStatus = "complete" | "partial" | "unavailable";

export class GameSourcePending extends Error {}

export async function captureCheckpoint(session: string, keep: string[], output?: string, game = false) {
  // Redirect before dropping privileges. Guest programs cannot replace the archive with a link.
  const archive = "checkpoint-" + randomUUID() + ".zip";
  try {
    const result = await sandboxExec(session, [
      "sh",
      "-ec",
      'umask 077; archive=$1; shift; "$@" > "/workspace/$archive"',
      "checkpoint",
      archive,
      ...guest,
      game ? "game" : "save",
      JSON.stringify(keep),
      output ?? "",
    ]);
    if (game && result.code === 3 && result.stderr.trim() === "GAME_SOURCE_PENDING")
      throw new GameSourcePending();
    if (result.code) throw new Error("Could not save project sources");
    const bytes = await downloadFile(session, archive, maxArchiveBytes);
    const names = new Set(checkpointSources(bytes).map((source) => source.path));
    const omitted = game ? 0 : [...new Set(keep)].filter((path) => !names.has(path)).length;
    const status =
      omitted > 0 || result.stderr.split(/\r?\n/).includes("PROJECT_CHECKPOINT_LIMITED")
        ? "partial"
        : "complete";
    return { bytes, status, omitted } as const;
  } finally {
    await sandboxExec(session, ["rm", "-f", "/workspace/" + archive], 1000, 5).catch(() => undefined);
  }
}

export async function replaceGameSources(session: string, archive: string) {
  const result = await sandboxExec(session, [...guest, "replace-game", "/workspace/" + archive], 1000, 10);
  if (result.code) throw new Error("Could not open the published game source");
}

export async function restoreCheckpoint(
  session: string,
  bytes: Buffer,
): Promise<{ path: string; bytes: number; excerpt?: string }[]> {
  const index = checkpointSources(bytes);
  const large = index.length > 64;
  await uploadFile(session, "restore.zip", bytes);
  const result = await sandboxExec(
    session,
    [...guest, large ? "restore-game" : "restore"],
    large ? 1000 : 160_000,
  );
  if (result.code) throw new Error("Could not restore project sources");
  if (large) {
    // Every file is restored. Surface only entry points in the model's context.
    if (result.stdout.trim() !== "restored") throw new Error("Incomplete game restore");
    return index.filter((item) => item.path.split("/").length <= 2).slice(0, 64);
  }
  const names: unknown = JSON.parse(result.stdout);
  if (
    !Array.isArray(names) ||
    !names.every((entry) => entry && typeof entry.path === "string" && Number.isSafeInteger(entry.bytes))
  )
    throw new Error("Invalid project sources");
  return names;
}

// Checkpoints contain only the stored (uncompressed) entries written by checkpoint.py.
// Build a small index so planning can read prior notes without allocating a computer.
export type ProjectSource = { path: string; bytes: number; excerpt?: string };
export function checkpointSources(
  bytes: Buffer,
  inspect?: (path: string, entry: Buffer) => void,
): ProjectSource[] {
  const invalid = () => new Error("Invalid project checkpoint");
  // checkpoint.py emits contiguous stored records, optionally with a data descriptor
  // when it writes to stdout. Reject extra records or competing names/lengths.
  const end = bytes.length - 22;
  if (
    end < 0 ||
    bytes.length > maxArchiveBytes ||
    bytes.readUInt32LE(end) !== 0x06054b50 ||
    bytes.readUInt32LE(end + 4) !== 0 ||
    bytes.readUInt16LE(end + 20) !== 0
  )
    throw invalid();
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (count > 4096 || bytes.readUInt16LE(end + 8) !== count || directory + bytes.readUInt32LE(end + 12) !== end)
    throw invalid();
  let central = directory,
    local = 0,
    total = 0,
    remaining = 12_000;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const sources: ProjectSource[] = [];
  const paths = new Set<string>();
  for (let i = 0; i < count; i++) {
    if (
      central + 46 > end ||
      bytes.readUInt32LE(central) !== 0x02014b50 ||
      local + 30 > directory ||
      bytes.readUInt32LE(local) !== 0x04034b50 ||
      bytes.readUInt32LE(central + 42) !== local
    )
      throw invalid();
    const flags = bytes.readUInt16LE(central + 8),
      size = bytes.readUInt32LE(central + 24);
    const checksum = bytes.readUInt32LE(central + 16),
      length = bytes.readUInt16LE(central + 28);
    // The bounded writer never emits ZIP64, extra fields, comments or multi-disk records.
    if (
      flags & ~0x808 ||
      bytes.readUInt16LE(local + 6) !== flags ||
      bytes.readUInt16LE(central + 10) ||
      bytes.readUInt16LE(local + 8) ||
      size !== bytes.readUInt32LE(central + 20) ||
      bytes.readUInt32LE(central + 30) ||
      bytes.readUInt16LE(central + 34) ||
      bytes.readUInt16LE(local + 26) !== length ||
      bytes.readUInt16LE(local + 28)
    )
      throw invalid();
    total += size;
    const dataStart = local + 30 + length,
      dataEnd = dataStart + size;
    const name = bytes.subarray(central + 46, central + 46 + length);
    if (
      central + 46 + length > end ||
      dataEnd > directory ||
      total > 12 * 1024 * 1024 ||
      !name.equals(bytes.subarray(local + 30, dataStart)) ||
      (!(flags & 0x800) && name.some((byte) => byte > 127))
    )
      throw invalid();
    const path = decoder.decode(name);
    const parts = path.split("/");
    if (
      Array.from(path).length > 220 ||
      parts.length > (parts[0] === "game" ? 16 : 8) ||
      (count > 64 && !path.startsWith("game/")) ||
      paths.has(path) ||
      parts.some((part) => !part || part.startsWith(".") || /[\\\p{C}]/u.test(part))
    )
      throw invalid();
    paths.add(path);
    const data = bytes.subarray(dataStart, dataEnd);
    if (crc32(data) !== checksum) throw invalid();
    if (flags & 8) {
      if (
        dataEnd + 16 > directory ||
        bytes.readUInt32LE(dataEnd) !== 0x08074b50 ||
        bytes.readUInt32LE(dataEnd + 4) !== checksum ||
        bytes.readUInt32LE(dataEnd + 8) !== size ||
        bytes.readUInt32LE(dataEnd + 12) !== size
      )
        throw invalid();
      local = dataEnd + 16;
    } else {
      if (
        bytes.readUInt32LE(local + 14) !== checksum ||
        bytes.readUInt32LE(local + 18) !== size ||
        bytes.readUInt32LE(local + 22) !== size
      )
        throw invalid();
      local = dataEnd;
    }
    central += 46 + length;
    const source: ProjectSource = { path, bytes: size };
    if (remaining && size <= 12_000 && /\.(?:md|txt|json|csv|tsv|py)$/i.test(path)) {
      const excerpt = data.subarray(0, Math.min(3000, remaining));
      source.excerpt = excerpt.toString("utf8");
      remaining -= excerpt.length;
    }
    inspect?.(path, data);
    sources.push(source);
  }
  if (local !== directory || central !== end) throw invalid();
  for (const { path } of sources) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      if (paths.has(parts.slice(0, depth).join("/"))) throw invalid();
    }
  }
  return sources;
}
