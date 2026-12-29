import { fictionalProjectSettings } from "./fixtures/services";
// Run only against the isolated database in docs/development/testing.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { directTurnScope } from "../lib/agent-binding";
import { db, transaction } from "../lib/db";
import { applyFamilyDecision } from "../lib/family-broker";
import { startProject } from "../lib/project-threads";
import { spokenRecipeReceipt } from "../lib/family-recipe";

if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1"
)
  throw new Error("Use a disposable local database with separate runtime and owner roles.");

fictionalProjectSettings();
const owner = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await owner.connect();
const household = randomUUID(),
  profileId = randomUUID(),
  sessionId = directTurnScope(profileId);
const recipe = {
  kind: "recipe",
  title: "Cookie bites",
  description: "Makes 6",
  ingredients: ["1 cup oats", "2 spoons of chocolate chips"],
  steps: ["Combine the ingredients.", "Shape six bites."],
};
const pdf = {
  kind: "pdf",
  title: recipe.title,
  text: "Makes 6\n\nIngredients\n- Oats\n\nSteps\n1. Mix.\n\nServing ideas\nShare with a friend.",
};
const note = { kind: "note", title: "Shopping list", text: "Oats and chocolate chips" };
const reviews: { artifact: { kind: string }; separateRequest?: string }[] = [];
let verdict = "ALLOW";
for (const key of [
  "DO_INFERENCE_API_KEY",
  "SPACES_BUCKET",
  "SPACES_REGION",
  "SPACES_ACCESS_KEY_ID",
  "SPACES_SECRET_ACCESS_KEY",
])
  process.env[key] = key === "SPACES_REGION" ? "nyc3" : "offline-fixture";
globalThis.fetch = async (_url, options) => {
  const { messages, model } = JSON.parse(String(options?.body));
  const data = JSON.parse(messages[1].content);
  assert.ok(data.artifact);
  if (data.separateRequest) assert.match(messages[0].content, /separate Saved item/);
  reviews.push(data);
  return Response.json({ model, choices: [{ finish_reason: "stop", message: { content: verdict } }] });
};

try {
  await owner.query("INSERT INTO households(id,allow_images,allow_workspace) VALUES($1,true,true)", [
    household,
  ]);
  await owner.query(
    "INSERT INTO profiles(id,household_id,name,allow_workspace,conversation_mode) VALUES ($1,$2,'Test Cook',true,'managed')",
    [profileId, household],
  );
  const chat = (await owner.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profileId]))
    .rows[0].id;
  const open = async (question: string) => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,status,question)
      VALUES($1,$2,$3,0,$4,'running',$5)`,
      [id, profileId, chat, sessionId, question],
    );
    return { id, profileId, sessionId };
  };
  const saved = async () =>
    (
      await owner.query("SELECT id,kind,body,status FROM family_items WHERE profile_id=$1 ORDER BY kind,id", [
        profileId,
      ])
    ).rows;
  const direct = async (
    question: string,
    command: Record<string, unknown>,
    expected: string[],
    printable?: boolean,
  ) => {
    const existing = new Set((await saved()).map((item) => item.id));
    const scope = await open(question);
    assert.equal(
      (
        await applyFamilyDecision(scope, "answer", command, undefined, undefined, undefined, undefined, {
          format: { printable },
        })
      ).status,
      200,
    );
    const items = (await saved()).filter((item) => !existing.has(item.id));
    assert.deepEqual(
      items.map((item) => item.kind),
      expected,
    );
    const turn = (
      await owner.query("SELECT status,answer,note_item_id,tool_outcomes FROM turns WHERE id=$1", [scope.id])
    ).rows[0];
    assert.equal(turn.status, "complete");
    assert.equal(turn.note_item_id, items.find((item) => item.kind === "note")?.id ?? null);
    assert.equal(turn.tool_outcomes[0].artifactId, items.find((item) => item.kind === "pdf")?.id);
    return { items, answer: turn.answer as string };
  };
  const request = "Make one chocolate chip cookie recipe PDF.";
  const raw = await direct(request, pdf, ["pdf"]);
  assert.equal(raw.items[0].body, pdf.text);
  const printed = await direct(request, recipe, ["pdf"], true);
  assert.equal(printed.items[0].status, "pending");
  assert.match(printed.items[0].body, /Makes 6[\s\S]*Ingredients[\s\S]*Steps/);
  assert.doesNotMatch(printed.answer, /note/i);
  assert.equal(reviews.at(-1)?.artifact.kind, "pdf");
  await direct(request, { ...recipe, printable: true, alsoSaveNote: "Make a shopping list" }, ["pdf"]);
  const both = await direct(
    request + " Include two variations. Also save the recipe as a note.",
    {
      ...recipe,
      printable: true,
      alsoSaveNote: "save the recipe as a note",
      variations: [
        { name: "Maple", ingredients: ["1 tsp maple syrup"] },
        { name: "Berry", ingredients: ["2 tbsp berries"] },
      ],
    },
    ["note", "pdf"],
  );
  assert.equal(both.items[0].body, both.items[1].body);
  assert.match(
    both.items[0].body,
    /Choose one variation\n\nMaple\n• 1 tsp maple syrup\n\nBerry\n• 2 tbsp berries\n\nSteps/,
  );
  assert.match(spokenRecipeReceipt(both.answer)!, /as a note.*PDF/);
  assert.equal(reviews.at(-1)?.separateRequest, "save the recipe as a note");
  const ordinary = await direct(
    "Save a recipe without a PDF.",
    { ...recipe, printable: true },
    ["note"],
    false,
  );
  assert.doesNotMatch(spokenRecipeReceipt(ordinary.answer)!, /PDF/);
  verdict = "DECLINE";
  await direct(request, recipe, [], true);
  verdict = "ALLOW";
  await owner.query("UPDATE households SET allow_workspace=false WHERE id=$1", [household]);
  const denied = await direct(request, recipe, [], true);
  assert.match(denied.answer, /turned off file creation/);
  await owner.query("UPDATE households SET allow_workspace=true WHERE id=$1", [household]);

  const origin = await open(request);
  assert.ok(
    await transaction((client) =>
      startProject(client, origin, { title: "Cookie bites", output: "pdf" }, undefined, "Cookie bites"),
    ),
  );
  const job = (
    await owner.query("SELECT id FROM turns WHERE origin_turn_id=$1 AND profile_id=$2", [origin.id, profileId])
  ).rows[0];
  const project = { id: job.id, profileId, sessionId };
  const tool = async (command: Record<string, unknown>, steering: string[] = []) =>
    (await applyFamilyDecision(project, "project_tool", command, undefined, undefined, steering)).json();
  const initial = await saved(),
    count = reviews.length;
  for (const command of [pdf, recipe, note, { ...note, saveRequest: "Write a shopping list" }])
    assert.match((await tool(command)).error, /Nothing saved/);
  assert.equal(reviews.length, count);
  assert.deepEqual(await saved(), initial);
  // A quote alone cannot authorize an extra item when review denies it.
  verdict = "DECLINE";
  await tool({ ...note, saveRequest: request });
  assert.equal(reviews.at(-1)?.separateRequest, request);
  assert.deepEqual(await saved(), initial);
  verdict = "ALLOW";
  const instruction = await open("Also save a separate recipe note and a shopping list.");
  await owner.query(
    "UPDATE turns SET status='complete',steers_turn_id=$1,answered_at=now(),answer='OK' WHERE id=$2",
    [job.id, instruction.id],
  );
  const extra = { ...recipe, saveRequest: "save a separate recipe note" };
  assert.match((await tool(extra)).error, /Nothing saved/);
  const receipt = await tool(extra, [instruction.id]);
  assert.match(receipt.message, /Saved as a note/);
  assert.doesNotMatch(receipt.message, /PDF/);
  assert.deepEqual(await tool({ ...extra, saveRequest: "separate recipe note" }, [instruction.id]), receipt);
  const list = await tool({ ...note, saveRequest: "a shopping list" }, [instruction.id]);
  assert.match(list.message, /saved your note/);
  const extras = (await saved()).filter((row) => !initial.some((item) => item.id === row.id));
  assert.deepEqual(
    extras.map((row) => row.kind),
    ["note", "note"],
  );
  assert.ok(extras.some((row) => row.body === note.text));
  assert.ok(extras.some((row) => row.body.includes("Ingredients")));
  console.log(
    "Passed one printable, recipe note, explicit extras, exclusions, review, permissions, helper steering and replay.",
  );
} finally {
  await owner.query("DELETE FROM households WHERE id=$1", [household]);
  await Promise.all([db.end(), owner.end()]);
}
