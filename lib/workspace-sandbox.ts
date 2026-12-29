import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { senderToken } from "./harness-sender";
import { boundedBytes } from "./family-inference";
import { harnessHttpError, projectEvent } from "./project-trace";
import { checkSessionQuota } from "./managed-provider";
import { workspaceLimit } from "./workspace-files";

type Session = { session_id: string; config_id: string; name: string; status: string };
const base = "https://api.digitalocean.com/v2/harness-runtime";
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
class SandboxHttpError extends Error {
  constructor(readonly status: number) {
    super("Sandbox provider HTTP " + status);
  }
}
export function verifiedDownload(payload: Buffer) {
  const data = payload.subarray(0, -73);
  if (payload.length <= 73 || payload.subarray(-73).toString() !== "DOWSSHA1" + sha(data) + "\n")
    throw new Error("Incomplete workspace transfer");
  return data;
}

async function request(path: string, init: RequestInit, timeoutMs = 32_000) {
  const send = (token: string) =>
    fetch(base + path, {
      ...init,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...init.headers, Authorization: "Bearer " + token },
    });
  const token = await senderToken(undefined, "workspace");
  let res = await send(token);
  if (res.status === 401) {
    await res.body?.cancel();
    res = await send(await senderToken(token, "workspace"));
  }
  if (!res.ok) harnessHttpError(path, init.method, res.status);
  if (!res.ok && res.status !== 404 && res.status !== 409) {
    await res.body?.cancel();
    throw new SandboxHttpError(res.status);
  }
  return res;
}

async function findSession(name: string, config: string) {
  const res = await request("/sessions?name=" + encodeURIComponent(name), {});
  const data = JSON.parse((await boundedBytes(res, 1_000_000)).toString());
  const session = (data.sessions as Session[] | undefined)?.find((s) => s.name === name);
  if (session && session.config_id !== config) throw new Error("Workspace config mismatch");
  return session;
}

export function privateSandboxManifest(spec: Record<string, unknown> | undefined) {
  if (!spec || spec.agent !== "none" || !Array.isArray(spec.egress) || spec.egress.length !== 0) return false;
  return Object.keys(spec).every((key) => ["agent", "size", "egress", "idle_timeout"].includes(key));
}

export async function openSandbox(turn: string, config: string) {
  const configResponse = await request("/configs/" + encodeURIComponent(config), {});
  const { config: stored } = JSON.parse((await boundedBytes(configResponse, 128000)).toString());
  if (stored?.id !== config || !privateSandboxManifest(stored.manifest))
    throw new Error("Project computer configuration does not match its network policy");
  const name = "files-" + turn;
  let session = await findSession(name, config);
  if (!session) {
    const res = await request("/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config_id: config }),
    });
    if (res.status === 409) {
      await checkSessionQuota(res);
      session = await findSession(name, config);
    } else {
      const data = JSON.parse((await boundedBytes(res, 128_000)).toString());
      session = data.session ?? data;
    }
  }
  if (!session?.session_id || session.config_id !== config) throw new Error("Workspace creation failed");
  const id = session.session_id;
  for (let i = 0; i < 45; i++) {
    const res = await request("/sessions/" + id, {});
    const data = JSON.parse((await boundedBytes(res, 128_000)).toString());
    const state = (data.session ?? data).status;
    if (state === "SESSION_STATUS_READY") return id;
    if (
      ![
        "SESSION_STATUS_CREATING",
        "SESSION_STATUS_PROVISIONING",
        "SESSION_STATUS_RESUMING",
        "SESSION_STATUS_PENDING",
      ].includes(state)
    )
      throw new Error("Workspace did not start");
    await wait(Math.min(1600, 200 * 2 ** Math.min(i, 3)));
  }
  throw new Error("Workspace startup timed out");
}

export async function removeSandbox(turn: string, config: string) {
  const session = await findSession("files-" + turn, config);
  if (session) {
    const res = await request("/sessions/" + session.session_id, { method: "DELETE" });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new Error("Workspace cleanup pending");
  }
}

export function temporarySandboxFailure(error: unknown) {
  return error instanceof SandboxHttpError
    ? error.status === 429 || error.status >= 500
    : error instanceof TypeError ||
        (error instanceof Error &&
          (error.name === "TimeoutError" || error.message === "Incomplete workspace transfer"));
}

async function transfer<T>(operation: "upload" | "download", attempt: () => Promise<T>) {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt();
    } catch (error) {
      if (!temporarySandboxFailure(error) || retry >= 1) throw error;
      projectEvent("file_transfer_retry", {
        tool: operation,
        status: error instanceof SandboxHttpError ? error.status : undefined,
      });
      await wait(500);
    }
  }
}

export async function uploadFile(id: string, path: string, bytes: Buffer) {
  const digest = sha(bytes);
  // Rewriting the same path with the same verified bytes has no extra effect.
  await transfer("upload", async () => {
    const res = await request("/sessions/" + id + "/workspace/upload?path=" + encodeURIComponent(path), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Content-Sha256": digest },
      body: new Uint8Array(bytes),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error("File upload failed");
  });
}

export async function downloadFile(id: string, path: string, limit = workspaceLimit) {
  return transfer("download", async () => {
    const res = await request("/sessions/" + id + "/workspace/download?path=" + encodeURIComponent(path), {});
    return verifiedDownload(await boundedBytes(res, limit + 73));
  });
}

export async function sandboxExec(id: string, argv: string[], stdoutLimit = 10000, timeoutSeconds = 23) {
  const res = await request(
    "/sessions/" + id + "/sandbox/exec",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ argv, timeout_seconds: timeoutSeconds }),
    },
    (timeoutSeconds + 9) * 1000,
  );
  const data = JSON.parse((await boundedBytes(res, 2_200_000)).toString());
  if (!Number.isInteger(data.exit_code)) throw new Error("Missing execution result");
  return {
    code: Number(data.exit_code),
    stdout: String(data.stdout ?? "").slice(0, stdoutLimit),
    stderr: String(data.stderr ?? "").slice(-1800),
  };
}

const bundles = new Map<string, Buffer>();

export async function prepareSandbox(id: string) {
  const system = await sandboxExec(id, [
    "python3",
    "-I",
    "-c",
    "import platform,sys;print(platform.machine(),sys.version_info.minor)",
  ]);
  const [arch, version] = system.stdout.trim().split(" ");
  if (system.code || version !== "12" || !["aarch64", "x86_64"].includes(arch))
    throw new Error("Unsupported workspace image");
  let bundle = bundles.get(arch);
  if (!bundle) {
    bundle = await readFile("workspace/bundles/" + arch + ".zip");
    bundles.set(arch, bundle);
  }
  await uploadFile(id, "sammy-runtime.zip", bundle);
  // Only the server-owned archive is extracted here. Guest-writable files are in files/.
  const ready = await sandboxExec(id, [
    "python3",
    "-I",
    "-c",
    [
      "import hashlib,os,pathlib,sys,zipfile",
      "root=pathlib.Path('/workspace')",
      "bundle=root/'sammy-runtime.zip'",
      "assert hashlib.sha256(bundle.read_bytes()).hexdigest()==sys.argv[1]",
      "with zipfile.ZipFile(bundle) as archive: archive.extractall(root)",
      "bundle.unlink()",
      "work=root/'files'; work.mkdir(exist_ok=True); os.chown(work,65534,65534)",
    ].join("\n"),
    sha(bundle),
  ]);
  if (ready.code) throw new Error("Workspace library setup failed");
}
