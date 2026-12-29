import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PoolClient } from "pg";
import { profileToolAvailability } from "../lib/family-content";
import { exploreCards, exploreStarters } from "../lib/explore-cards";
import {
  availableCapabilityGuidance,
  availableCapabilityLabels,
  familyCapabilities,
  handheldHelpFromWeb,
} from "../lib/family-capabilities";
import { familyToolsAvailable, type ContextTurn } from "../lib/family-context";
import { familyAnswerLimit } from "../lib/family-policy";
import {
  recipeAnswer,
  printableRecipeFooter,
  recipeFooter,
  spokenRecipeReceipt,
  pdfIllustration,
  printableRecipe,
} from "../lib/family-recipe";
import { readStreamContent } from "../lib/decision-stream";
import { prepareManagedSay } from "../lib/managed-primary";
import { gameInstructions, handheldGameGuidance } from "../lib/handheld/device-games";
import { parsePrimaryAction } from "../lib/primary-action";

const recipe = {
  kind: "recipe",
  title: "Banana boats",
  description: "Serves two",
  ingredients: ["1 banana", "2 tablespoons yogurt"],
  steps: ["Peel the banana.", "Add the yogurt."],
};

function offlineToolClient(t: TestContext) {
  for (const key of [
    "DO_INFERENCE_API_KEY",
    "SPACES_BUCKET",
    "SPACES_REGION",
    "SPACES_ACCESS_KEY_ID",
    "SPACES_SECRET_ACCESS_KEY",
    "ACTION_GATEWAY_TOKEN",
    "ACTION_GATEWAY_ENDPOINT_ID",
  ]) {
    const old = process.env[key];
    process.env[key] = key === "SPACES_REGION" ? "nyc3" : "offline-fixture";
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  return {
    query: () => assert.fail("capability discovery should not need a database"),
  } as unknown as PoolClient;
}

test("files permission removes quick PDFs without removing notes or ordinary recipes", async (t) => {
  const client = offlineToolClient(t);
  const turn: ContextTurn = {
    question: "Make a recipe",
    voice: false,
    use_current_location: false,
    weather_default_city: null,
    conversation_id: "fixture",
    context_revision: 0,
    memory_enabled: false,
    allow_web: false,
    allow_images: false,
  };
  const disabled = await familyToolsAvailable(client, "fixture", { ...turn, allow_workspace: false });
  assert.equal(disabled.capabilities.pdf, false);
  assert.equal(disabled.tools.pdf, undefined);
  assert.ok(disabled.tools.note);
  assert.ok(disabled.tools.recipe);
  const enabled = await familyToolsAvailable(client, "fixture", { ...turn, allow_workspace: true });
  assert.equal(enabled.capabilities.pdf, true);
  assert.ok(enabled.tools.pdf);
  assert.equal(Object.hasOwn(enabled.tools, "link"), false);
  const helper = await familyToolsAvailable(client, "fixture", {
    ...turn,
    allow_workspace: true,
    origin_turn_id: "assignment",
  });
  for (const tool of ["pdf", "recipe", "note"]) assert.match(helper.tools[tool], /saveRequest/);
  assert.match(helper.tools.pdf, /submit_result/);
  assert.doesNotMatch(helper.tools.recipe, /printable:true/);
});

test("Explore drafts match the main chat tools under each household permission combination", async (t) => {
  const client = offlineToolClient(t);
  for (const allow_web of [true, false])
    for (const allow_images of [true, false])
      for (const allow_workspace of [true, false])
        for (const allow_weather of [true, false])
          for (const allow_location of [true, false]) {
            const profile = {
              allow_web,
              allow_images,
              allow_workspace,
              allow_weather,
              allow_location,
              toolAvailability: profileToolAvailability(),
              chat_ready: true,
              memory_enabled: true,
            };
            const { tools, capabilities } = await familyToolsAvailable(client, "fixture", {
              ...profile,
              voice: false,
              memory_enabled: true,
              conversation_id: "main",
              context_revision: 0,
            });
            const starters = exploreStarters(profile);
            for (const [id, card] of Object.entries(exploreCards)) {
              if (!("prompt" in card)) {
                assert.equal(starters.has(id), false, card.title);
                continue;
              }
              const action = familyCapabilities[id as keyof typeof familyCapabilities].action;
              const enabled =
                action === "project" || action === "workspace"
                  ? capabilities[action]
                  : Object.hasOwn(tools, action);
              assert.equal(starters.get(id), enabled ? card.prompt : undefined, card.title);
            }
          }
  delete process.env.SPACES_BUCKET;
  const profile = {
    allow_web: true,
    allow_images: true,
    allow_workspace: true,
    allow_weather: false,
    allow_location: false,
    toolAvailability: profileToolAvailability(),
    chat_ready: true,
    memory_enabled: false,
  };
  assert.equal(exploreStarters({ ...profile, chat_ready: false }).size, 0);
  const limited = exploreStarters(profile);
  assert.ok(limited.has("notes") && limited.has("web") && limited.has("projects"));
  assert.ok(!limited.has("art") && !limited.has("webImages") && !limited.has("pdf"));
});

test("Explore and conversational game guidance teach the same fixed hoop", () => {
  const games = { swims: true, questions: true, hoops: true };
  const { detail, tip } = exploreCards.hoops;
  for (const text of [
    detail + " " + tip,
    handheldHelpFromWeb,
    handheldGameGuidance(games),
    gameInstructions(games),
  ]) {
    assert.match(text, /fixed hoop|hoop stays put/i);
    assert.match(text, /30.second/i);
    assert.match(text, /straight up/i);
    assert.doesNotMatch(text, /moving (hoop|basket)|hoop moves|aim .*ahead/i);
  }
  assert.doesNotMatch(handheldGameGuidance({ ...games, hoops: false }), /hoops|basketball/i);
});

test("member guidance follows enabled tools and explains the destination of each result", () => {
  const game = availableCapabilityGuidance(["project"]);
  assert.match(game, /Game Boy Color game in .*project/);
  assert.match(game, /Saved.*Chromatic.*Play/);
  assert.match(game, /Download .*ROM.*separate cartridge writer/);
  assert.match(game, /source in the web app’s project code reader/);
  assert.doesNotMatch(game, /set.*timers|connected Google service|Make original artwork/i);

  const restricted = availableCapabilityGuidance(["read", "note"]);
  assert.match(restricted, /public link/);
  assert.match(restricted, /earlier reply in Saved/);
  assert.match(restricted, /unavailable in this conversation/);
  assert.doesNotMatch(restricted, /Download .*ROM|press Play|share sources|project code reader/);
  assert.deepEqual(availableCapabilityLabels(["read", "note"]), ["Read a web page", "Notes"]);
  assert.ok(!availableCapabilityGuidance(["say", "note"]).includes(familyCapabilities.answers.description));
  assert.match(handheldHelpFromWeb, /compatible handheld device/);
  assert.match(handheldHelpFromWeb, /Sammy Swims.*Twenty Questions.*Sammy Hoops/);
  assert.match(handheldHelpFromWeb, /web app cannot launch/);
});

test("recipe notes keep measured ingredients and ordered steps while voice confirms the save", () => {
  const text = recipeAnswer(recipe);
  assert.ok(text);
  assert.match(
    text,
    /Ingredients\n• 1 banana\n• 2 tablespoons yogurt\n\nSteps\n1\. Peel the banana\.\n2\. Add the yogurt\./,
  );
  assert.equal(spokenRecipeReceipt(text), undefined);
  assert.match(
    spokenRecipeReceipt(text + "\n\n" + recipeFooter) ?? "",
    /Banana boats.*First step: Peel the banana/,
  );
  assert.equal(recipeAnswer({ ...recipe, ingredients: [] }), undefined);
});

test("recipe variations are validated for both primary and helper actions", () => {
  const maple = { name: "Maple", ingredients: ["1 tsp syrup"] };
  const command = { ...recipe, variations: [maple] };
  assert.deepEqual(parsePrimaryAction(JSON.stringify(command), ["recipe"]), { decision: command });
  assert.ok("problem" in parsePrimaryAction(JSON.stringify(command), ["say"]));
  // Reserve room for the printable receipt in the reviewed answer.
  const lines = Array(12).fill("x".repeat(475));
  const variation = (size: number) => ({ ...maple, ingredients: [...lines, "x".repeat(size)] });
  const base = recipeAnswer({ ...recipe, variations: [variation(1)] });
  assert.ok(base);
  const remaining = familyAnswerLimit - (base + "\n\n" + printableRecipeFooter).length + 1;
  assert.ok(remaining > 0 && remaining < 500);
  const fits = { ...recipe, variations: [variation(remaining)] };
  assert.equal((recipeAnswer(fits) + "\n\n" + printableRecipeFooter).length, familyAnswerLimit);
  assert.deepEqual(parsePrimaryAction(JSON.stringify(fits), ["recipe"]), { decision: fits });
  for (const bad of [
    [],
    [null],
    [{ ...maple, name: "A\nB" }],
    [{ ...maple, ingredients: [] }],
    [{ ...maple, extra: "unreviewed" }],
    Array(31).fill(maple),
    [variation(remaining + 1)],
  ]) {
    assert.equal(recipeAnswer({ ...recipe, variations: bad }), undefined);
    assert.ok("problem" in parsePrimaryAction(JSON.stringify({ ...recipe, variations: bad })));
  }
});

test("completed skill decisions reach the action parser without speculative speech", async () => {
  for (const command of [
    recipe,
    { kind: "pdf", title: "Reef", text: "Coral grows slowly." },
    { kind: "device_alert", target: "timer", operation: "set", seconds: 300 },
  ]) {
    const data = { choices: [{ delta: { content: JSON.stringify(command) }, finish_reason: "stop" }] };
    const body = new Response("data: " + JSON.stringify(data) + "\n").body!;
    const raw = await readStreamContent(
      body,
      prepareManagedSay(() => assert.fail("unexpected speech")),
    );
    assert.deepEqual(parsePrimaryAction(raw!), { decision: command });
  }
});

test("printable recipes have one owner and respect a member's exclusions", () => {
  assert.equal(printableRecipe(undefined, false, true), true);
  assert.equal(printableRecipe(true, false), true);
  assert.equal(printableRecipe(true, false, false), false);
  assert.equal(printableRecipe(true, true, true), false);
  assert.equal(printableRecipe(false, false), false);
});

test("illustrations require a model prompt or checked direction and respect a veto", () => {
  assert.match(
    pdfIllustration("Add a coloring illustration of a banana boat.", "Snack", undefined, true) ?? "",
    /banana boat/,
  );
  assert.equal(pdfIllustration("A text-only PDF", "Snack", "A banana", false), undefined);
  assert.equal(pdfIllustration("A photo checklist", "Snack", undefined), undefined);
});
