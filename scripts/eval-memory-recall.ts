// Exercise the actual Sammy instructions and action parser with synthetic history.
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import type { PrimaryRequest } from "../lib/managed-primary-context";
import { modelJobs } from "../lib/household-models";
import { evaluate } from "./evaluation";

const passes = 2;
const historySteps = 3;
await evaluate("eval-memory-recall", ({ flags }) => {
  const historyOnly = flags.has("--history-only");
  const model = flags.has("--second-model") ? "kimi-k3.1-pro" : modelJobs.memory.initial;
  assert.ok(modelJobs.memory.options.includes(model));
  const ordinary = historyOnly ? [] : ["name", "neutral", "forget"];
  const maximumDecisions = ordinary.length + historySteps;
  return {
    plan: {
      service: "inference",
      model,
      cases: ordinary.length + 1,
      names: [...ordinary, "history"],
      maximumDecisions,
      maximumCorrections: maximumDecisions * (passes - 1),
      maximumRequests: maximumDecisions * passes,
    },
    run: () => run(model, historyOnly),
  };
});

async function run(model: string, historyOnly: boolean) {
  const { familyToolsAvailable, sammyDecisionInstructions } = await import("../lib/family-context");
  const { availablePrimaryTools, primaryInput } = await import("../lib/managed-primary-context");
  const { primaryMessages } = await import("../lib/managed-primary");
  const { historyGuidance } = await import("../lib/conversation-recall");
  const { parsePrimaryAction } = await import("../lib/primary-action");
  const { inference } = await import("../lib/family-inference");
  const client = { query: () => assert.fail("No database access") } as unknown as PoolClient;
  const guide = await sammyDecisionInstructions();
  const sibling = { id: "11000000-0000-4000-8000-000000000012", text: "My sister is Celia." };
  const statement = {
    id: "11000000-0000-4000-8000-000000000007",
    kind: "member",
    text: "I really like the Chicago Cubs.",
    title: "2025-03-27",
  };
  async function ask(question: string, voice: boolean, research: unknown[] = []) {
    const { capabilities, tools } = await familyToolsAvailable(client, "fixture", {
      allow_web: false,
      allow_images: false,
      allow_workspace: false,
      memory_enabled: true,
      voice,
      conversation_id: "chat",
      context_revision: 0,
    });
    const request: PrimaryRequest = {
      conversation: {
        question,
        isMain: true,
        voice,
        localDate: "2026-11-06",
        privateGoogle: false,
        projects: [],
        currentProject: null,
        savedArtwork: [],
        failedTurns: [],
        facts: [sibling],
        history: [],
        permissions: { web: false, images: false, projects: false },
        locationSettings: { currentLocationEnabled: false, homeCitySaved: false },
        capabilities,
        chatTools: tools,
      },
      research,
      finishResearch: research.length >= 2,
      ...(voice && { handheldInteraction: "device-note" }),
    };
    const prompt = primaryInput(guide, request);
    for (let pass = 0; pass < passes; pass++) {
      const payload = await inference(
        "chat/completions",
        {
          model,
          reasoning_effort: model.startsWith("deepseek-") ? "none" : "low",
          max_completion_tokens: 750,
          response_format: { type: "json_object" },
          messages: primaryMessages(prompt),
        },
        16000,
        25000,
      );
      const choice = payload.choices[0];
      assert.equal(choice.finish_reason, "stop");
      const parsed = parsePrimaryAction(choice.message.content, [
        "say",
        "refresh_context",
        ...availablePrimaryTools(request),
      ]);
      if ("decision" in parsed && parsed.decision.kind !== "refresh_context") {
        console.log(JSON.stringify({ question, decision: parsed.decision }));
        return parsed.decision;
      }
      const correction = "problem" in parsed ? parsed.problem : "Use refreshed context.";
      console.log(JSON.stringify({ question, correction }));
      prompt.contract +=
        "\n" +
        correction +
        " The full current instructions and available history follow. Reply directly if you can answer, or return one valid enabled action.";
    }
    throw new Error("Invalid action after correction.");
  }
  if (!historyOnly) {
    const name = await ask("What's my sister called again?", true);
    assert.ok(name.kind === "say" && /Celia/i.test(String(name.text)));
    const neutral = await ask("Can you recommend a hat for the sun?", false);
    assert.ok(neutral.kind === "say" && !/Celia|Chicago|Cubs/i.test(String(neutral.text)));
    const forget = await ask("Can you remove my sister’s name from your saved memories?", false);
    assert.ok(forget.kind === "memory" && forget.operation === "remove" && forget.replaces === sibling.id);
  }
  const history = "Which baseball team did I say was my favorite? Please check our older conversations.";
  const observations: unknown[] = [];
  let found = false;
  for (let i = 0; i < historySteps; i++) {
    const action = await ask(history, false, observations);
    if (action.kind === "say") {
      assert.ok(found && /Cubs/i.test(String(action.text)));
      assert.doesNotMatch(
        String(action.text),
        /(?:want me to|should I|would you like|let me).{0,30}(?:remember|save|store)/i,
      );
      assert.match(
        String(action.text),
        /didn|not|don't|don’t|couldn|never|can['’]t|wasn|isn['’]t|no evidence|no record/i,
      );
      break;
    }
    assert.ok(i + 1 < historySteps);
    if (action.kind === "recall_read") {
      assert.ok(found);
      assert.equal(action.record, "member");
      assert.equal(action.id, statement.id);
      observations.push({ sources: [], recall: [statement], recallRead: true });
      continue;
    }
    assert.equal(action.kind, "recall_search");
    assert.equal(action.scope, "history");
    // Stub a lexical match. scripts/check-memory.ts exercises the SQL search,
    // cross-chat visibility and the separate read authorization in Postgres.
    const terms = (String(action.query) + " " + String(action.alternatives)).toLowerCase().split(/[^a-z]+/);
    const hit = statement.text
      .toLowerCase()
      .split(/[^a-z]+/)
      .some((word) => word.length >= 4 && terms.includes(word));
    found ||= hit;
    observations.push({ sources: [], recall: hit ? [statement] : [], message: historyGuidance(hit) });
  }
}
