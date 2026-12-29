// Offline only. No credentials, database access, dispatch, review or playback.
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { historyGuidance } from "../../lib/conversation-recall";
import { deviceContextChange, liveThreadContext } from "../../lib/device-thread-context";
import {
  familyContext,
  familyToolsAvailable,
  sammyDecisionInstructions,
  sammyPersonality,
} from "../../lib/family-context";
import { primaryMessages } from "../../lib/managed-primary";
import { primaryInput, type PrimaryRequest } from "../../lib/managed-primary-context";
import { deviceGameTurn } from "../../lib/handheld/device-game-turn";
import { liveStartup } from "../../lib/handheld/live-startup";
import { projectedProfile, today, type Profile } from "./profiles";

export type Mode = "main" | "thread" | "project" | "note" | "delegated" | "live";
export type Exchange = [member: string, sammy: string];
export type Stimulus = {
  mode: Mode;
  question: string;
  history?: Exchange[];
  speech?: Exchange[];
  facts?: string[];
  timeline?: { start: string; asOf?: string; editedAt?: string; memory?: "pending" | "complete" };
  pastStatement?: string;
  project?: { title: string; brief: string };
  offline?: boolean;
};

const games = { hoops: true, swims: true, questions: true };
// Fixed alongside today so this fixture also runs on revisions before member-time.ts.
const localTime = "Saturday 15:45 GMT-6 America/Chicago";
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
export const projectId = id(3);
export const speechId = (index: number) => id(50 + index);
// Start with an empty household, then supply only the case's synthetic records.
// No connection is opened. Profile selection and row permissions are exercised
// separately by scripts/check-profile-identity.ts on a disposable database.
const client = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PoolClient;

// Match a fully provisioned installation even on a laptop without provider keys.
export function fixtureEnvironment() {
  for (const key of [
    "DO_INFERENCE_API_KEY",
    "SPACES_BUCKET",
    "SPACES_REGION",
    "SPACES_ACCESS_KEY_ID",
    "SPACES_SECRET_ACCESS_KEY",
    "ACTION_GATEWAY_TOKEN",
    "ACTION_GATEWAY_ENDPOINT_ID",
  ]) {
    process.env[key] = key === "SPACES_REGION" ? "nyc3" : "offline-fixture";
  }
}

export async function promptFor(item: Stimulus, profile?: Profile, previous?: Profile) {
  const { mode, question, project, timeline } = item;
  const voice = mode === "live" || mode === "note" || mode === "delegated";
  const isMain = mode !== "thread" && mode !== "project";
  const turn = {
    question,
    memberProfile: profile && (await projectedProfile(profile)),
    local_date: today,
    local_time: localTime,
    is_main: isMain,
    use_current_location: false,
    weather_default_city: null,
    conversation_mode: "managed" as const,
    project_title: mode === "project" ? project?.title : undefined,
    voice,
    device_alerts: voice,
    memory_enabled: true,
    memory_edited_at: timeline?.editedAt ? new Date(timeline.editedAt) : undefined,
    allow_web: !item.offline,
    allow_workspace: true,
    allow_images: true,
    allow_weather: true,
    allow_location: true,
    conversation_id: mode === "project" ? projectId : id(2),
    context_revision: 0,
  };
  const facts = (item.facts ?? []).map((text, i) => ({
    id: id(10 + i),
    text,
    ...(timeline?.asOf && { asOf: new Date(timeline.asOf) }),
  }));
  const history = (item.history ?? []).map(([question, answer], i) => ({
    id: id(30 + i),
    ...(timeline && { time: new Date(Date.parse(timeline.start) + i * 60000) }),
    ...(timeline?.memory === "pending" && { pending: true }),
    question,
    answer,
  }));
  const calls = (item.speech ?? [])
    .flatMap((pair) => pair)
    .map((text, i) => ({
      id: speechId(i),
      role: i % 2 ? "assistant" : "user",
      text,
      state: "complete",
      time: new Date(timeline ? Date.parse(timeline.start) + i * 60000 : Date.UTC(2026, 11, 18, 12, i)),
    }));
  const currentProject = project ? { id: projectId, title: project.title } : null;
  if (mode === "live") {
    const { tools, capabilities } = await familyToolsAvailable(client, id(1), turn);
    const available = [...Object.keys(tools), ...(capabilities.project ? ["project"] : [])];
    async function snapshot(memberProfile: typeof turn.memberProfile) {
      // Real calls always have a profile. The anonymous comparison strips
      // that one field from the same projection before creating a session.
      const settings = {
        ...turn,
        memberProfile: memberProfile ?? { name: "Example" },
        localDate: today,
        localTime,
      };
      const empty = await liveThreadContext(
        client,
        { profile_id: id(1), conversation_id: turn.conversation_id, context_revision: 0 },
        settings,
        undefined,
        undefined,
        available,
      );
      return JSON.stringify({
        ...JSON.parse(empty),
        memberProfile,
        history,
        calls,
        projects: currentProject ? [currentProject] : [],
        facts,
      });
    }
    const current = await snapshot(turn.memberProfile);
    const initial = previous ? await snapshot(await projectedProfile(previous)) : current;
    if (profile) assert.deepEqual(JSON.parse(current).memberProfile, turn.memberProfile);
    const { session } = liveStartup(await sammyPersonality(), initial, "balanced", 100, { games });
    const change = deviceContextChange(initial, current);
    if (previous)
      assert(
        !change.reset && "profileUpdate" in change && change.profileUpdate,
        "Missing Live profile replacement",
      );
    // The question is a script for the caller, never text seeded into session.input.
    return {
      kind: "live" as const,
      session,
      caller: question,
      ...("profileUpdate" in change && { profileUpdate: change.profileUpdate }),
    };
  }

  const context = await familyContext(client, { profileId: id(1) }, turn);
  if (profile) {
    assert("memberProfile" in context, "The production context did not carry the selected profile.");
    assert.deepEqual(context.memberProfile, turn.memberProfile);
  }
  // projectChoices includes the active additional chat even on its first turn.
  // Use a neutral title in both arms, never a scenario title or a rater note.
  const choice =
    currentProject ?? (mode === "thread" ? { id: turn.conversation_id, title: "Conversation" } : null);
  const projects = choice
    ? [{ id: choice.id, archived: false, running: false, title: choice.title, game: null }]
    : [];
  const request: PrimaryRequest = {
    conversation: {
      ...context,
      isMain,
      facts,
      history: history.map(({ id, ...pair }) => ({
        replyId: id,
        ...pair,
        toolOutcomes: timeline?.memory === "complete" ? [{ tool: "memory", outcome: pair.answer }] : [],
        forecast: undefined,
        sources: [],
      })),
      ...(isMain && { recentCallSpeech: calls }),
      projects,
      ...(mode === "project" &&
        project && {
          projectContext: {
            brief: project.brief,
            originalRequest: project.brief,
            instructions: [],
            lastAttempt: "complete",
            latestReviewedAnswer: history.at(-1)?.answer,
            sources: [],
          },
        }),
    },
    handheldInteraction: mode === "note" ? "device-note" : mode === "delegated" ? "device-call" : undefined,
    finishResearch: false,
    research: item.pastStatement
      ? [
          {
            sources: [],
            recallRead: false,
            message: historyGuidance(true),
            recall: [{ id: id(4), kind: "member", title: "2025-04-01", text: item.pastStatement }],
          },
        ]
      : [],
  };
  let instructions: string | undefined, actions: readonly string[] | undefined;
  if (mode === "note") {
    // A recording cannot load a round. Read only its actual device guidance.
    const game = await deviceGameTurn(
      { id: id(5), profileId: id(1), sessionId: "fixture" },
      Buffer.alloc(0),
      question,
      undefined,
      new AbortController().signal,
      () => assert.fail("Unexpected game"),
      { available: games },
    );
    assert.equal(game.immediate, false);
    instructions = game.instructions;
    actions = game.deviceActions;
  }
  const input = primaryInput(await sammyDecisionInstructions(), request, instructions, actions);
  return { kind: "decision" as const, messages: primaryMessages(input) };
}

export function promptText(sample: Awaited<ReturnType<typeof promptFor>>) {
  return sample.kind === "live"
    ? [
        sample.session.instructions,
        ...sample.session.input.flatMap((m) => m.content.map((part) => part.text)),
        ...(typeof sample.profileUpdate === "string" ? [sample.profileUpdate] : []),
      ]
    : sample.messages.map((m) => m.content);
}
