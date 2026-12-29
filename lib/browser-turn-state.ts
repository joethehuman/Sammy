import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { ConversationResearchState } from "./conversation-research";
import { transaction } from "./db";
import type { familyContext, Scope } from "./family-context";
import { liveTurn, type Turn } from "./family-context";
import type { ToolRead } from "./family-tools";
import type { PrimaryInput } from "./managed-primary-context";
import type { DocumentFormat } from "./work-intent";

type Context = Awaited<ReturnType<typeof familyContext>> & { isMain: boolean };
type InitialContext = {
  context: Context;
  instructions: string;
  retry?: import("./project-threads").RetryCandidate;
};
type BrowserAccess = "memory" | "project" | "image_read" | "weather" | "location" | "saved_home" | "google";

// Use the same categories as db/005_browser_privacy.sql and db/013_location_preferences.sql. Record only data
// actually present in the cache. An offered tool alone has no dependency.
export function browserAssetAccess(assets: readonly { kind: string }[]): BrowserAccess[] {
  const used = new Set<BrowserAccess>();
  for (const { kind } of assets) {
    if (kind === "image") used.add("image_read");
    if (kind === "file" || kind === "pdf" || kind === "game") used.add("project");
  }
  return [...used];
}

function initialAccess(context: Context): BrowserAccess[] {
  const selected = context.selectedAsset;
  const used = new Set(
    browserAssetAccess([
      ...(context.recentAssets ?? []),
      ...(selected && "kind" in selected ? [selected] : []),
    ]),
  );
  if (context.facts.length) used.add("memory");
  if (context.privateGoogle) used.add("google");
  if (context.savedArtwork.length) used.add("image_read");
  if (
    context.projectRequest ||
    context.projectContext ||
    context.recentProjectFiles?.length ||
    context.projects.length
  )
    used.add("project");
  return [...used];
}

export type BrowserTurnProgress = {
  step: number;
  bootstrapped: boolean;
  privateGoogle?: boolean;
  research: ConversationResearchState<ToolRead>;
  pending?: {
    finishing: boolean;
    decision?: Record<string, unknown>;
    allowLookup?: boolean;
    format?: DocumentFormat;
  };
};

export class BrowserTurnDetached extends Error {
  constructor() {
    super("Browser turn worker detached");
  }
}

const interruptedLookup: ToolRead = {
  sources: [],
  message: "An earlier lookup was interrupted before I could confirm the result.",
};

export class BrowserTurnExecution {
  constructor(
    readonly scope: Scope,
    readonly signal: AbortSignal,
  ) {}

  async context(client: PoolClient, create: () => Promise<InitialContext>) {
    this.signal.throwIfAborted();
    const {
      rows: [job],
    } = await client.query<{ context: string | null; progress: BrowserTurnProgress | null }>(
      "SELECT context,progress FROM browser_turn_jobs WHERE turn_id=$1",
      [this.scope.id],
    );
    if (!job) throw new BrowserTurnDetached();
    if (job.context) return { ...(JSON.parse(job.context) as InitialContext), progress: job.progress };
    const initial = await create();
    await client.query("UPDATE browser_turn_jobs SET context=$2,cached_access=$3 WHERE turn_id=$1", [
      this.scope.id,
      JSON.stringify(initial),
      initialAccess(initial.context),
    ]);
    return { ...initial, progress: job.progress };
  }

  async save(progress: BrowserTurnProgress) {
    await this.owned(async (client) => {
      await client.query("UPDATE browser_turn_jobs SET progress=$2 WHERE turn_id=$1", [
        this.scope.id,
        JSON.stringify(progress),
      ]);
    });
  }

  async input(key: string, input: PrimaryInput): Promise<PrimaryInput> {
    return this.owned(async (client, turn) => {
      if (Boolean(input.privateGoogle) !== turn.private_google)
        throw new Error("Private managed context changed");
      // A replacement worker reruns the stateless decision from the same saved input.
      // Text, not JSONB, keeps the original key order.
      const {
        rows: [saved],
      } = await client.query<{ input: string }>(
        `UPDATE browser_turn_jobs
        SET prompts=CASE WHEN prompts ? $2 THEN prompts ELSE jsonb_set(prompts,ARRAY[$2::text],to_jsonb($3::text)) END
        WHERE turn_id=$1 RETURNING prompts->>$2 AS input`,
        [this.scope.id, key, JSON.stringify(input)],
      );
      const recorded = JSON.parse(saved.input) as PrimaryInput;
      if (Boolean(recorded.privateGoogle) !== Boolean(input.privateGoogle))
        throw new Error("Private managed replay context changed");
      return recorded;
    });
  }

  async read(key: string, lookup: () => Promise<ToolRead>) {
    const { reserved, result } = await this.owned(async (client) => {
      const {
        rows: [saved],
      } = await client.query<{ reserved: boolean; result: ToolRead | null }>(
        "SELECT reads ? $2 AS reserved,reads->$2 AS result FROM browser_turn_jobs WHERE turn_id=$1",
        [this.scope.id, key],
      );
      if (!saved.reserved)
        await client.query(
          "UPDATE browser_turn_jobs SET reads=jsonb_set(reads,ARRAY[$2::text],'null') WHERE turn_id=$1",
          [this.scope.id, key],
        );
      return saved;
    });
    if (reserved) return result ?? interruptedLookup;
    return lookup();
  }

  async review(text: string, check: () => Promise<string>) {
    const key = createHash("sha256").update(text).digest("hex");
    const previous = await this.owned(async (client) => {
      const {
        rows: [saved],
      } = await client.query<{ result: string | null }>(
        "SELECT reviews->>$2 AS result FROM browser_turn_jobs WHERE turn_id=$1",
        [this.scope.id, key],
      );
      return saved.result;
    });
    if (previous !== null) return previous;
    const result = await check();
    await this.owned(async (client) => {
      await client.query(
        "UPDATE browser_turn_jobs SET reviews=jsonb_set(reviews,ARRAY[$2::text],to_jsonb($3::text)) WHERE turn_id=$1",
        [this.scope.id, key, result],
      );
    });
    return result;
  }

  private async owned<T>(work: (client: PoolClient, turn: Turn) => Promise<T>) {
    this.signal.throwIfAborted();
    return transaction(async (client) => {
      const turn = await liveTurn(client, this.scope);
      if (!turn || turn.reply_withdrawn_at) throw new BrowserTurnDetached();
      this.signal.throwIfAborted();
      return work(client, turn);
    });
  }
}

// Record a result in the same transaction as its durable tool outcomes.
export async function saveBrowserTurnRead(
  client: PoolClient,
  turnId: string,
  key: string | undefined,
  result: ToolRead,
  dependencies: BrowserAccess[] = [],
) {
  if (!key) return;
  const used = new Set(dependencies);
  if (result.privateGoogle) used.add("google");
  if (result.recall?.some((entry) => entry.kind === "memory")) used.add("memory");
  if (result.recall?.some((entry) => entry.kind === "game")) used.add("project");
  await client.query(
    `UPDATE browser_turn_jobs SET reads=jsonb_set(reads,ARRAY[$2::text],$3::jsonb),
    cached_access=cached_access || $4::text[] WHERE turn_id=$1 AND reads ? $2`,
    [turnId, key, JSON.stringify(result), [...used]],
  );
}
