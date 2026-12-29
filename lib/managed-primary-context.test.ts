import { routeDeliverable } from "./project-routing";
import type { PoolClient } from "pg";
import { deviceGameTurn } from "./handheld/device-game-turn";
import { liveStartup } from "./handheld/live-startup";
import { exploreCards } from "./explore-cards";
import {
  familyCapabilities,
  gamePlayback,
  handheldControls,
  handheldGames,
  handheldHelp,
  handheldHelpAtHome,
  handheldHelpOnCall,
} from "./family-capabilities";
import { familyToolsAvailable, sammyPersonality, sammyDecisionInstructions } from "./family-context";
import { familySexualContentRule } from "./family-publication-policy";
import {
  familySkillGuidance,
  familySkills,
  projectSkillFiles,
  projectSkillGuidance,
} from "./family-skill-library";
import { primaryMessages, primaryTextDecision } from "./managed-primary";
import assert from "node:assert/strict";
import test from "node:test";
import { primaryInput, type PrimaryRequest } from "./managed-primary-context";
import { parsePrimaryAction } from "./primary-action";

function reply(replyId: string, question: string, answer: string) {
  return { replyId, question, answer, toolOutcomes: [], forecast: undefined, sources: [] };
}

function request(): PrimaryRequest {
  return {
    conversation: {
      isMain: true,
      question: "What comes next?",
      voice: true,
      localDate: "2026-11-26",
      privateGoogle: false,
      projects: [],
      currentProject: null,
      savedArtwork: [],
      failedTurns: [],
      facts: [{ id: "memory", text: "I like otters." }],
      history: [reply("previous", "What do otters eat?", "Some sea otters eat sea urchins.")],
      permissions: { web: false, images: false, projects: true },
      locationSettings: { currentLocationEnabled: false, homeCitySaved: false },
      capabilities: {
        workspace: false,
        project: true,
        projectInternet: false,
        deviceAlerts: false,
        search: false,
        read: false,
        webImages: false,
        images: false,
        memory: true,
        notes: true,
        location: false,
        weather: false,
        pdf: false,
      },
      chatTools: { note: "Save a note." },
    },
    finishResearch: false,
    research: [],
  };
}

test("a project thread allows plain conversation and reserves the handoff for actual work", () => {
  const turn = request();
  turn.conversation.voice = turn.conversation.isMain = false;
  turn.conversation.currentProject = { id: "room", title: "Lagoon" };
  turn.conversation.projects = [{ id: "room", title: "Lagoon", archived: false, game: null, status: null }];
  const { contract } = primaryInput("guide", turn);
  assert.match(contract, /Use say for brainstorming.*correcting a misunderstanding/);
  assert.match(contract, /thread title identifies where you are/);
  assert.match(contract, /changes to work in progress.*answers to a waiting prompt/);
  assert.match(contract, /Leave the result and follow-up questions to the project/);
  turn.conversation.capabilities.project = false;
  assert.doesNotMatch(
    primaryInput("guide", turn).contract,
    /Use project when asked|changes to work in progress/,
  );
});

function wireInput(input: ReturnType<typeof primaryInput>) {
  return primaryMessages(input)
    .map((message) => message.content)
    .join("\n");
}

test("each request includes the current guide, approvals, permissions and facts", () => {
  const current = request();
  current.conversation.history.push(reply("another", "Find my project.", "Your project is ready."));
  const first = wireInput(primaryInput("STATIC PERSONA", current));
  assert.match(first, /STATIC PERSONA/);
  assert.match(first, /Some sea otters eat sea urchins/);
  assert.match(first, /Your project is ready/);
  assert.match(first, /I like otters/);
  assert.match(first, /"web":false/);
  assert.match(first, /"availableTools":\["note","project"\]/);
  current.conversation.history[0].answer = "The family review changed that answer.";
  const corrected = wireInput(primaryInput("STATIC PERSONA", current));
  assert.match(corrected, /family review changed/);
  assert.doesNotMatch(corrected, /Some sea otters eat sea urchins/);
});

test("a new request stays distinct from the preceding project delivery", () => {
  const turn = request();
  turn.conversation.voice = false;
  turn.conversation.question = "Make a printable cloud journal.";
  turn.conversation.history = [reply("earlier", "Make a table.", "The table is ready to download.")];
  const [system, user] = primaryMessages(primaryInput("guide", turn));
  assert.match(system.content, /latest message is conversation\.question/);
  assert.match(system.content, /history only to understand earlier turns and resolve references/);
  assert.doesNotMatch(system.content, /cloud journal|table is ready/);
  const [current, previous] = user.content.split("\n").map((line) => JSON.parse(line));
  assert.equal(current.conversation.question, turn.conversation.question);
  assert.deepEqual(previous.historyIds, ["earlier"]);
  assert.equal(previous.history[0].answer, turn.conversation.history[0].answer);
  turn.conversation.history = [];
  assert.deepEqual(primaryMessages(primaryInput("guide", turn))[0], system);
});

test("edits use the member’s selected file while copies and restores still require a reference", () => {
  const turn = request();
  turn.conversation.voice = false;
  turn.conversation.question = "Move the title above the drawing.";
  const ref = "file:00000000-0000-4000-8000-000000000001";
  turn.conversation.selectedAsset = { kind: "pdf", title: "Cloud journal", ref };
  const [system, user] = primaryMessages(primaryInput("guide", turn));
  assert.match(system.content, /Never promise work in say/);
  assert.match(system.content, /Omit assetRef, threadId and operation for that edit/);
  assert.doesNotMatch(system.content, /revision use project with the exact assetRef/);
  assert.match(system.content, /exact assetRef and no threadId for version actions/);
  assert.equal(JSON.parse(user.content.split("\n")[0]).conversation.selectedAsset.ref, ref);
  const example = system.content.match(/\{"kind":"project","reviseAsset":true,[^}]+\}/)?.[0];
  assert.ok(example);
  const parsed = parsePrimaryAction(example, ["project"]);
  assert.ok("decision" in parsed && parsed.decision.kind === "project" && parsed.decision.reviseAsset);
  assert.equal(parsed.decision.assetRef, undefined);
  assert.equal(parsed.decision.threadId, undefined);
  turn.conversation.capabilities.project = false;
  assert.doesNotMatch(primaryInput("guide", turn).contract, /Omit assetRef/);
  turn.conversation.capabilities.project = true;
  turn.conversation.selectedAsset = { unavailable: true };
  assert.doesNotMatch(primaryInput("guide", turn).contract, /Omit assetRef/);
  turn.conversation.selectedAsset = { kind: "image", title: "Sunset", ref };
  assert.doesNotMatch(primaryInput("guide", turn).contract, /Omit assetRef/);
  delete turn.conversation.selectedAsset;
  assert.match(primaryInput("guide", turn).contract, /revision use project with the exact assetRef/);
});

test("private primary inputs retain their lane on exact-wire replay", () => {
  const work = request();
  work.conversation.privateGoogle = true;
  work.conversation.voice = false;
  work.conversation.chatTools = { google_action: "Approved Google follow-up." };
  work.conversation.capabilities.project = false;
  work.conversation.history = [
    reply("private", "Summarize my approved result", "Fictional private identifier"),
  ];
  const input = primaryInput("Private follow-up", work);
  const replayed = JSON.parse(JSON.stringify(input));
  assert.equal(replayed.privateGoogle, true);
  assert.match(replayed.contract, /Only answer privately/);
  assert.match(replayed.contract, /cannot be saved, searched or passed to a project/);
  assert.match(wireInput(replayed), /Fictional private identifier/);
  assert.match(wireInput(replayed), /"availableTools":\["google_action"\]/);
  assert.equal(primaryInput("Public request", request()).privateGoogle, undefined);
});

test("every conversational path receives the shared character and content rule once", async () => {
  const persona = await sammyPersonality();
  assert.match(persona, /shark and AI companion who helps/);
  assert.match(persona, /PG for everyone/);
  const guide = await sammyDecisionInstructions();
  const systems = [liveStartup(persona, "{}", "balanced", 100).session.instructions];
  for (const surface of ["main", "thread", "project", "device-talk", "device-note", "device-call"] as const) {
    const turn = request();
    turn.conversation.isMain = surface !== "thread" && surface !== "project";
    turn.conversation.voice = surface.startsWith("device-");
    if (surface === "device-note" || surface === "device-call") turn.handheldInteraction = surface;
    if (surface === "project") turn.conversation.currentProject = { id: "project", title: "My game" };
    const [system] = primaryMessages(primaryInput(guide, turn));
    systems.push(system.content);
    assert.match(system.content, /Return one JSON object/);
    assert.equal(system.content.includes("Markdown inside the JSON"), !turn.conversation.voice);
    assert.doesNotMatch(system.content, /Sammy helper|Give instructions|Answer and continue/);
  }
  for (const text of systems) {
    assert.equal(text.split(persona).length, 2);
    assert.equal(text.split(familySexualContentRule).length, 2);
    assert.equal(text.split("You are Sammy").length, 2);
    assert.doesNotMatch(text, /pocket\s+shark/i);
    assert.match(text, /Never send private family details/);
    assert.match(text, /only the requested items/);
    assert.match(text, /savedFactCount.*partial.*examples.*check.*verify/i);
    assert.match(text, /Never confirm a pending memory change/);
    assert.match(text, /even without a question/i);
    assert.match(text, /more conversation.*more detail.*fewer words/i);
    assert.match(text, /stories.*characters.*satisfying ending/i);
    assert.doesNotMatch(text, /one dry line|keep even deep answers/i);
    assert.equal(text.split(gamePlayback).length, 2);
  }
  assert.match(
    gamePlayback,
    /only built-in games.*cannot run custom Game Boy Color games.*web app.*compatible cartridge hardware/,
  );
  assert.ok(
    projectSkillFiles.find((skill) => skill.name === "sammy-game-boy-studio")?.contents.includes(gamePlayback),
  );
});

test("requested reading level guidance reaches web, notes, live voice and project briefs", async () => {
  const guide = await sammyDecisionInstructions();
  const question = "Explain why the ocean looks blue like I’m seven.";
  const turn = request();
  turn.conversation.question = question;
  for (const interaction of [undefined, "device-note", "device-call"] as const) {
    turn.handheldInteraction = interaction;
    turn.conversation.voice = Boolean(interaction);
    const [system, user] = primaryMessages(primaryInput(guide, turn));
    assert.match(system.content, /requested age or reading level from the first sentence/);
    assert.match(system.content, /familiar.*one idea at a time.*explain new words/);
    assert.match(system.content, /never how old the speaker is/);
    assert.match(system.content, /brief with the goal, audience, requested reading level/);
    assert.ok(user.content.includes(question));
  }
  const live = liveStartup(await sammyPersonality(), "{}", "balanced", 100);
  assert.match(live.session.instructions, /requested age or reading level from the first sentence/);
  assert.match(live.session.instructions, /only the requested items/);
});

test("Talk and chat get the family skill catalog without granting additional actions", () => {
  const voice = request();
  voice.conversation.question = "What can I cook with rice?";
  const chat = { ...voice, conversation: { ...voice.conversation, voice: false } };
  for (const turn of [voice, chat]) {
    const input = primaryInput("guide", turn);
    assert.match(input.instructions, /recipe-creation:.*enabled recipe action/);
    assert.match(input.instructions, /running-coach:.*current mileage/);
    assert.match(input.instructions, /hands-on-crafts:.*adult help/);
    assert.deepEqual(JSON.parse(input.current).conversation.availableTools, ["note", "project"]);
  }
});

test("assemble only enabled instructions and keep every specialist file on the helper", async (t) => {
  for (const key of [
    "DO_INFERENCE_API_KEY",
    "SPACES_BUCKET",
    "SPACES_REGION",
    "SPACES_ACCESS_KEY_ID",
    "SPACES_SECRET_ACCESS_KEY",
    "ACTION_GATEWAY_TOKEN",
    "ACTION_GATEWAY_ENDPOINT_ID",
  ]) {
    const previous = process.env[key];
    process.env[key] = key === "SPACES_REGION" ? "nyc3" : "fixture";
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const db = { query: () => assert.fail("unexpected database call") } as unknown as PoolClient;
  const guide = await sammyDecisionInstructions();
  const assemble = async (enabled: boolean, voice = false, privateGoogle = false) => {
    const { tools, capabilities } = await familyToolsAvailable(db, "synthetic", {
      allow_web: enabled,
      allow_images: enabled,
      allow_workspace: enabled,
      allow_weather: true,
      allow_location: true,
      memory_enabled: true,
      voice,
      device_alerts: voice,
      private_google: privateGoogle,
      conversation_id: "main",
      context_revision: 0,
    });
    const conversation = {
      ...request().conversation,
      question: "Why is the ocean blue?",
      voice,
      history: [],
      facts: [],
      capabilities,
      chatTools: tools,
      privateGoogle,
      permissions: { web: enabled, images: enabled, projects: enabled },
    };
    return { ...request(), conversation };
  };
  const full = await assemble(true);
  const pack = (req: PrimaryRequest) => {
    const input = primaryInput(guide, req);
    const [system, user] = primaryMessages(input);
    assert.equal(system.content.split(familySexualContentRule).length, 2);
    assert.equal(
      system.content.includes("first use recall_search with scope history"),
      !!req.conversation.chatTools.recall_search,
    );
    assert.match(system.content, /Never send private family details/);
    assert.ok(user.content.includes(req.conversation.question));
    assert.ok(!system.content.includes(req.conversation.question));
    return { text: system.content, ...JSON.parse(input.instructions.split("\n").at(-1)!) };
  };
  const ordinary = pack(full);
  assert.match(ordinary.chatTools.edit_photo, /crop/);
  assert.doesNotMatch(ordinary.chatTools.edit_photo, /generat/);
  t.diagnostic(
    "Empty main web system characters with media, search, projects and memory enabled: " + ordinary.text.length,
  );
  assert.ok(ordinary.text.length < 29949, "exceeds the original empty conversation payload");
  assert.deepEqual(
    Object.keys(ordinary.actionFields).sort(),
    [
      "say",
      "refresh_context",
      "project",
      "workspace",
      "search",
      "read",
      "weather",
      "location",
      "note",
      "recipe",
      "pdf",
      "generate_image",
      "find_image",
      "memory",
      "asset_search",
      "asset_versions",
      "asset_inspect",
      "edit_photo",
      "edit_pdf",
      "recall_search",
      "recall_read",
    ].sort(),
  );
  assert.equal(ordinary.actionFields.recipe["printable?"], "boolean");
  assert.match(ordinary.actionFields.recipe["variations?"], /name.*ingredients/);
  assert.match(ordinary.text, /## for main headings.*1\. for ordered steps/);
  assert.match(ordinary.text, /compact Markdown table/);
  assert.match(ordinary.actionFields.recipe["alsoSaveNote?"], /text/);
  assert.match(ordinary.chatTools.recipe, /one PDF/);
  assert.doesNotMatch(ordinary.text, /automaticMemory/);
  assert.match(ordinary.text, /original threadId/);
  assert.match(ordinary.text, /reviseAsset:true/);
  assert.match(ordinary.actionFields.project["operation?"], /fork.*restore/);
  assert.match(ordinary.actionFields.asset_search["assetKind?"], /game.*note/);
  assert.match(ordinary.actionFields.note["assetRef?"], /exact ref/);
  assert.match(ordinary.text, /household admin/i);
  assert.doesNotMatch(ordinary.text, /left,top,width,height|exact form field names|\/workspace\/game-studio/);
  const selected = pack({
    ...full,
    conversation: {
      ...full.conversation,
      selectedAsset: {
        kind: "image",
        title: "Sunset",
        ref: "media:00000000-0000-4000-8000-000000000001",
      },
    },
  });
  assert.match(selected.chatTools.edit_photo, /left,top,width,height/);
  assert.doesNotMatch(selected.chatTools.edit_photo, /operation.type generate/);
  assert.doesNotMatch(selected.chatTools.edit_pdf, /exact form field names/);
  const discovered = pack({ ...full, research: [{ assets: [{ kind: "pdf" }] }] });
  assert.match(discovered.chatTools.edit_pdf, /exact form field names/);
  assert.equal(discovered.actionFields.edit_pdf.operation, ordinary.actionFields.edit_pdf.operation);
  const limited = pack(await assemble(false));
  assert.ok(limited.chatTools.recipe);
  assert.equal(limited.actionFields.recipe["printable?"], undefined);
  assert.equal(limited.actionFields.recipe["alsoSaveNote?"], undefined);
  assert.equal(limited.actionFields.say["automaticMemory?"], undefined);
  for (const kind of ["generate_image", "edit_pdf", "project", "workspace", "search", "device_alert"]) {
    assert.ok(!limited.actionFields[kind] && !limited.chatTools[kind]);
  }
  const handheld = pack(await assemble(true, true));
  assert.doesNotMatch(handheld.text, /## for main headings|compact Markdown table/);
  assert.match(handheld.chatTools.device_alert, /signed seconds/);
  assert.ok(!handheld.actionFields.workspace && handheld.actionFields.project);
  const privateLane = pack(await assemble(true, false, true));
  assert.deepEqual(Object.keys(privateLane.actionFields), ["say", "refresh_context"]);
  assert.doesNotMatch(privateLane.text, /edit_photo|recipe-creation|generate_image/);
  assert.equal(projectSkillFiles.length, familySkills.length);
  for (const skill of familySkills) {
    assert.ok(projectSkillGuidance.includes(skill.description));
    assert.ok(
      projectSkillFiles
        .find((file) => file.name === "sammy-" + skill.name)
        ?.contents.includes(skill.instructions),
    );
    assert.ok(!ordinary.text.includes(skill.instructions));
  }
});

test("web, Live and voice notes share handheld help without turning questions into commands", async () => {
  const games = { swims: true, hoops: true, questions: true };
  const question = "How do I play Sammy Hoops?";
  const guide = await sammyDecisionInstructions();
  const turn = request();
  turn.conversation.question = question;
  turn.conversation.voice = false;
  const [web] = primaryMessages(primaryInput(guide, turn));
  assert.match(web.content, /Here means the web app/);
  assert.match(web.content, /web app cannot launch a handheld game or set a handheld alert/);
  assert.doesNotMatch(web.content, /play_hoops|device_alert/);

  const noteTurn = (available: typeof games, words = question) =>
    deviceGameTurn(
      { id: "fixture", profileId: "fixture", sessionId: "fixture" },
      Buffer.alloc(0),
      words,
      undefined,
      new AbortController().signal,
      () => assert.fail("unexpected launch"),
      { available },
    );
  const device = await noteTurn(games);
  assert.equal(device.immediate, false);
  turn.handheldInteraction = "device-note";
  turn.conversation.voice = true;
  const limitedGames = { ...games, hoops: false };
  const limitedDevice = await noteTurn(limitedGames);
  const [limitedNote] = primaryMessages(
    primaryInput(guide, turn, limitedDevice.instructions, limitedDevice.deviceActions),
  );
  const client = { query: () => assert.fail("unexpected database query") } as unknown as PoolClient;
  const { tools, capabilities } = await familyToolsAvailable(client, "fixture", {
    voice: true,
    device_alerts: true,
    memory_enabled: true,
    allow_web: false,
    allow_images: false,
    allow_workspace: true,
    conversation_id: "main",
    context_revision: 0,
  });
  turn.conversation.chatTools = tools;
  turn.conversation.capabilities = capabilities;
  const [note] = primaryMessages(primaryInput(guide, turn, device.instructions, device.deviceActions));
  assert.match(note.content, /sent you a voice note/);
  // Real capabilities and a clear distinction between playing and explaining
  // remain the same when the member asks about a game.
  assert.match(note.content, /play_hoops/);
  assert.match(note.content, /informational questions/);
  const play = "Can we play Twenty Questions?";
  const game = await noteTurn(games, play);
  const [playNote] = primaryMessages(
    primaryInput(
      guide,
      { ...turn, conversation: { ...turn.conversation, question: play } },
      game.instructions,
      game.deviceActions,
    ),
  );
  assert.match(playNote.content, /Voice notes never continue a round/);

  const personality = await sammyPersonality();
  const live = liveStartup(personality, '{"tools":["device_alert"]}', "balanced", 100, { games }).session
    .instructions;
  assert.match(live, /speaking to you live/);
  for (const text of [note.content, live]) {
    assert.match(text, /Here means this device/);
    assert.doesNotMatch(text, /Here means the web app/);
  }
  for (const text of [web.content, note.content, live]) {
    for (const part of [handheldHelp, handheldGames.hoops.description, familyCapabilities.alerts.description]) {
      assert.equal(text.split(part).length, 2, "include once: " + part);
    }
  }

  const limitedLive = liveStartup(personality, '{"tools":[]}', "balanced", 100, { games: limitedGames }).session
    .instructions;
  for (const text of [limitedNote.content, limitedLive]) {
    assert.ok(text.includes(handheldHelp));
    assert.ok(!text.includes(familyCapabilities.alerts.description));
    assert.doesNotMatch(text, /Sammy Hoops|play_hoops|device_alert/);
  }

  const [system, user] = primaryMessages(primaryInput(guide, turn, device.instructions, device.deviceActions));
  assert.ok(system.content.includes(handheldHelp));
  assert.ok(web.content.includes(familySkillGuidance));
  assert.doesNotMatch(user.content, /deviceActionOnly/);
  assert.match(system.content, /swimming|Swimming/);
  assert.match(system.content, /play_hoops/);

  const privateTurn = request();
  privateTurn.conversation.voice = false;
  privateTurn.conversation.privateGoogle = true;
  assert.ok(!primaryMessages(primaryInput(guide, privateTurn))[0].content.includes(handheldHelp));
});

test("only active calls qualify the button and Settings directions before giving idle steps", async () => {
  const guide = await sammyDecisionInstructions();
  const turn = request();
  const system = () => primaryMessages(primaryInput(guide, turn))[0].content;
  const live = liveStartup(await sammyPersonality(), "{}", "balanced", 100).session.instructions;
  turn.handheldInteraction = "device-call";
  for (const text of [live, system()]) {
    assert.match(
      text,
      /already on a call.*warn first.*upper button now hangs up.*idle home with the screen on.*next call.*bright blue ring.*Listening/,
    );
    assert.match(
      text,
      /volume or brightness.*can’t change it.*hang up.*pull down.*home.*Settings.*themselves/i,
    );
    assert.ok(
      !text.includes(exploreCards.handheld.call),
      "an idle call instruction can lead someone to hang up",
    );
    assert.equal(text.split(handheldHelpOnCall).length, 2);
    assert.equal(text.split(handheldHelp).length, 2);
  }
  turn.handheldInteraction = "device-note";
  assert.ok(system().includes(handheldHelpAtHome));
  assert.doesNotMatch(system(), /upper button now hangs up/);
  turn.handheldInteraction = undefined;
  assert.doesNotMatch(system(), /upper button now hangs up/);
  turn.conversation.voice = false;
  assert.ok(system().includes(handheldHelpAtHome));
  assert.doesNotMatch(system(), /upper button now hangs up/);
});

test("handheld directions match Explore and distinguish controls and indicators from live state", () => {
  const { detail, call, note, tip } = exploreCards.handheld;
  assert.match(
    detail,
    /screen is dark.*either button just wakes it.*At home, tap the lower button to turn it off/,
  );
  for (const text of [detail, handheldHelpAtHome, handheldHelpOnCall])
    assert.ok(text.includes(handheldControls.wake));
  assert.ok(handheldHelpAtHome.indexOf(handheldControls.wake) < handheldHelpAtHome.indexOf(call));
  for (const line of [call, note, tip]) assert.ok(handheldHelpAtHome.includes(line));
  assert.match(
    call,
    /Tap the upper button.*bright blue ring.*Listening.*before you speak.*Tap again to hang up/,
  );
  assert.match(note, /Hold the upper button.*ring turns red.*Release to send.*lower button.*cancel.*stop/);
  assert.match(
    tip,
    /right for Games.*left for alarms and timers.*down from the top for Settings.*upper button to return home/,
  );
  assert.ok(Buffer.byteLength(handheldHelpAtHome) <= 1024, "keep shared handheld help within 1 KiB");
  assert.match(handheldHelpAtHome, /only on request.*without acting/);
  assert.match(
    handheldHelpAtHome,
    /No live access to screen.*battery level.*connection.*volume.*brightness.*Settings are manual/,
  );
  assert.match(handheldHelpAtHome, /idle home.*end any call first/);
  assert.match(
    handheldHelp,
    /Tap or drag four bars per row.*Right raises Volume.*no mute.*Brightness.*Left lowers/,
  );
  assert.match(handheldHelp, /Home dot.*green with Wi-Fi.*red without/);
  assert.match(handheldHelp, /Red speech bubble.*recent voice failure.*Wi-Fi.*45 seconds/);
  assert.match(handheldHelp, /Amber battery.*low charge while discharging/);
  assert.match(handheldHelp, /Live call.*main Sammy chat.*transcript/);
});

test("permission, instruction and device role changes apply on the next request", () => {
  const changed = request();
  changed.conversation.capabilities.project = false;
  changed.conversation.permissions.projects = false;
  const restricted = wireInput(primaryInput("guide, revised", changed));
  assert.match(restricted, /guide, revised/);
  assert.match(restricted, /"availableTools":\["note"\]/);
  const helper = request();
  helper.conversation.isMain = false;
  helper.conversation.voice = false;
  helper.conversation.currentProject = { id: "project", title: "My game" };
  assert.match(wireInput(primaryInput("guide", helper)), /My game/);
  assert.match(
    wireInput(primaryInput("guide", request(), "This device can play a game.")),
    /This device can play a game/,
  );
});

test("here follows the current interaction when a member switches between speech and the web app", () => {
  const turn = request();
  turn.conversation.history.push(reply("device", "Can I play it here?", "You’re on the handheld device."));
  turn.handheldInteraction = "device-note";
  assert.match(primaryInput("guide", turn).contract, /sent you a voice note/);
  assert.match(primaryInput("guide", turn).contract, /reason up front.*short complete sentence/);
  assert.doesNotMatch(primaryInput("guide", turn).contract, /five to ten words|140 words|450 bytes/);
  turn.handheldInteraction = "device-call";
  const call = primaryInput("guide", turn);
  assert.match(call.contract, /speaking to you live on their paired handheld device/);
  assert.match(call.contract, /first 450 bytes/);
  assert.match(primaryInput("guide", request()).contract, /140 words to fit playback/);
  turn.conversation.voice = false;
  const web = primaryInput("guide", turn);
  assert.match(web.contract, /typing in their main Sammy conversation in the web app/);
  assert.doesNotMatch(web.contract, /Here means this device/);
  assert.doesNotMatch(wireInput(web), /speaking to you live on their paired handheld device/);
  turn.conversation.isMain = false;
  assert.match(primaryInput("guide", turn).contract, /The member is typing in a chat in the web app/);
  turn.conversation.currentProject = { id: "project", title: "My game" };
  assert.match(primaryInput("guide", turn).contract, /The member is typing in this project’s thread/);
});

test("a retry reconstructs the complete request from the stored input", () => {
  const input = primaryInput("FULL GUIDE", request());
  const replayed = JSON.parse(JSON.stringify(input));
  assert.equal(wireInput(replayed), wireInput(input));
  assert.match(wireInput(replayed), /FULL GUIDE/);
  assert.match(wireInput(replayed), /sea urchins/);
});

test("a natural managed reply enters the same say path as a complete structured answer", () => {
  assert.deepEqual(primaryTextDecision("  The library opens at nine.  "), {
    kind: "say",
    text: "The library opens at nine.",
  });
  assert.deepEqual(primaryTextDecision('{"kind":"search","query":"library hours"}'), {
    kind: "search",
    query: "library hours",
  });
  assert.equal(primaryTextDecision('{"kind":"note","title":'), undefined);
  assert.equal(primaryTextDecision("`\`\`json\ninvalid\n`\`\`"), undefined);
});

test("primary action validation rejects unknown, unavailable and malformed actions", () => {
  const enabled = ["say", "search", "note", "weather", "play_swims"];
  for (const invalid of [
    '{"kind":"unknown"}',
    '{"kind":"pdf","title":"A reef","text":"fish"}',
    '{"kind":"search"}',
    '{"kind":"search","query":42}',
    '{"kind":"search","query":"reef","extra":"unexpected"}',
    '{"kind":"note","excerpt":"no source"}',
    '{"kind":"play_swims","text":"unexpected"}',
  ])
    assert.ok("problem" in parsePrimaryAction(invalid, enabled));
  assert.deepEqual(parsePrimaryAction('{"kind":"weather"}', enabled), { decision: { kind: "weather" } });
  assert.deepEqual(parsePrimaryAction('{"kind":"note"}', enabled), { decision: { kind: "note" } });
  assert.deepEqual(parsePrimaryAction('{"kind":"play_swims"}', enabled), { decision: { kind: "play_swims" } });
  assert.ok("problem" in parsePrimaryAction('{"kind":"play_swims"}', ["say"]));
});

test("public deck creation and illustrated printables go to a helper while private work and simple edits stay direct", () => {
  const ctx = request().conversation;
  ctx.capabilities.images = ctx.capabilities.pdf = true;
  ctx.capabilities.projectSlides = true;
  const create = {
    kind: "google_action",
    tool: "google-slides_create_presentation",
    arguments: { private: "discard" },
  };
  const edit = { ...create, tool: "google-slides_batch_update_presentation" };
  const page = { kind: "pdf", title: "Otters", prompt: "Outlined otters" };
  const plain = { kind: "pdf", title: "Lunch", text: "Soup" };
  assert.equal(routeDeliverable(create, ctx).kind, "project");
  assert.doesNotMatch(JSON.stringify(routeDeliverable(create, ctx)), /discard/);
  assert.equal(routeDeliverable(edit, ctx), edit);
  assert.equal(routeDeliverable(page, ctx).output, "pdf");
  assert.equal(routeDeliverable(plain, ctx), plain);
  assert.equal(routeDeliverable(page, ctx, { illustrate: false }).kind, "say");
  assert.equal(routeDeliverable(create, { ...ctx, privateGoogle: true }), create);
  ctx.capabilities.project = false;
  assert.equal(routeDeliverable(create, ctx), create);
  assert.equal(routeDeliverable(page, ctx), page);
});
