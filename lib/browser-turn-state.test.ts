import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { BrowserTurnDetached, BrowserTurnExecution, saveBrowserTurnRead } from "./browser-turn-state";
import { ConversationResearch } from "./conversation-research";
import { db } from "./db";
import type { PrimaryInput } from "./managed-primary-context";
import type { ToolRead } from "./family-tools";

test("a replacement browser worker uses exact saved prompts, lookup receipts and reviewed text", async (t) => {
  const prompts = new Map<string, string>();
  const readings = new Map<string, ToolRead | null>();
  const reviews = new Map<string, string>();
  const profileId = "synthetic-browser-profile";
  let activeClaim = "first";
  let privateGoogle = false;
  const client = {
    async query(sql: string, values: string[] = []) {
      const [, key, data] = values;
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.startsWith("SELECT set_config")) {
        assert.equal(values[0], profileId);
        return { rows: [{ restricted: true }] };
      }
      if (sql.startsWith("SELECT context_revision")) return { rows: [{ context_revision: 1 }], rowCount: 1 };
      if (sql.includes("FOR UPDATE OF t"))
        return { rows: values[3] === activeClaim ? [{ private_google: privateGoogle }] : [] };
      if (sql.includes("RETURNING prompts")) {
        if (!prompts.has(key)) prompts.set(key, data);
        return { rows: [{ input: prompts.get(key) }] };
      }
      if (sql.startsWith("SELECT reads"))
        return { rows: [{ reserved: readings.has(key), result: readings.get(key) }] };
      if (sql.includes("SET reads=jsonb_set")) {
        readings.set(key, data ? JSON.parse(data) : null);
        return { rows: [] };
      }
      if (sql.startsWith("SELECT reviews")) return { rows: [{ result: reviews.get(key) ?? null }] };
      if (sql.includes("SET reviews=jsonb_set")) {
        reviews.set(key, data);
        return { rows: [] };
      }
      throw new Error("Unexpected database statement in test: " + sql);
    },
    release() {},
  } as unknown as PoolClient;
  t.mock.method(db, "connect", async () => client);
  const signal = new AbortController().signal;
  const scope = { profileId, id: "synthetic-browser-turn", sessionId: `direct:${profileId}` };
  const first = new BrowserTurnExecution({ ...scope, browserClaim: activeClaim }, signal);
  const input: PrimaryInput = {
    instructions: "Original instructions",
    contract: "Contract",
    capabilitiesFingerprint: "permissions",
    history: [],
    current: "Original question",
  };
  assert.equal(JSON.stringify(await first.input("decision-0", input)), JSON.stringify(input));
  const result = { sources: [], message: "Synthetic lookup result" };
  assert.deepEqual(
    await first.read("result", async () => {
      await saveBrowserTurnRead(client, scope.id, "result", result);
      return result;
    }),
    result,
  );
  await assert.rejects(
    first.read("interrupted", async () => {
      throw new Error("Worker stopped");
    }),
    /Worker stopped/u,
  );
  assert.equal(await first.review("Candidate text", async () => "Reviewed text"), "Reviewed text");

  activeClaim = "replacement";
  const replacement = new BrowserTurnExecution({ ...scope, browserClaim: activeClaim }, signal);
  const rebuilt = { ...input, current: "Settings changed" };
  assert.equal(JSON.stringify(await replacement.input("decision-0", rebuilt)), JSON.stringify(input));
  await assert.rejects(first.input("decision-1", input), BrowserTurnDetached);
  const noLookup = () => assert.fail("A replacement must not repeat the lookup");
  assert.deepEqual(await replacement.read("result", async () => noLookup()), result);
  assert.match((await replacement.read("interrupted", async () => noLookup())).message ?? "", /interrupted/u);
  assert.equal(
    await replacement.review("Candidate text", async () => assert.fail("Review already completed")),
    "Reviewed text",
  );

  privateGoogle = true;
  await assert.rejects(replacement.input("decision-1", rebuilt), /Private managed context changed/u);
  await assert.rejects(
    replacement.input("decision-0", { ...rebuilt, privateGoogle: true }),
    /Private managed replay context changed/u,
  );
  const privateInput = { ...input, privateGoogle: true, current: "An approved synthetic private observation" };
  assert.deepEqual(await replacement.input("decision-1", privateInput), privateInput);
  assert.deepEqual(
    await replacement.input("decision-1", { ...privateInput, current: "Refresh after restart" }),
    privateInput,
  );
});

test("research resumes with the observations and duplicate request budget it already used", () => {
  const original = new ConversationResearch<ToolRead>();
  const lookup = { kind: "search", query: "synthetic question" };
  assert.equal(original.attempt(lookup), true);
  original.observations.push({ sources: [], message: "Synthetic observation" });

  const resumed = new ConversationResearch(JSON.parse(JSON.stringify(original.snapshot())));
  assert.deepEqual(resumed.observations, original.observations);
  assert.equal(resumed.attempt(lookup), false);
  assert.equal(resumed.finish, true);
});
