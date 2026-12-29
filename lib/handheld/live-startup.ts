import { randomUUID } from "node:crypto";
import { availableCapabilityGuidance, familyCapabilities, handheldHelpOnCall } from "../family-capabilities";
import { interactionGuidance } from "../sammy-interaction";
import { boardGames, handheldGameGuidance, type GameContext } from "./device-games";
import { openAIVoices, type VoicePreset } from "../voice-presets";

// session.input has an 8192-token limit. Keeping UTF-8 below 8 KB is
// conservative even for non-Latin names, emoji and code.
export function boundedLiveContext(context: string) {
  if (Buffer.byteLength(context) <= 7900) return context;
  const {
    tools,
    memberProfile,
    localDate,
    localTime,
    activeAlerts,
    memoryEditedAt,
    savedFactCount,
    facts,
    ...rest
  } = JSON.parse(context);
  const fixed = { tools, memberProfile, localDate, localTime, activeAlerts, memoryEditedAt, savedFactCount };
  type Row = Record<string, unknown>;
  const rows: Record<string, Row[]> = { facts: facts ?? [], ...rest };
  rows.history?.reverse();
  rows.calls?.reverse();
  const chosen: Record<string, Row[]> = {};
  for (const [key, group] of Object.entries(rows)) {
    const reserve = key === "calls" ? 2 : key === "history" || key === "facts" ? 1 : 0;
    chosen[key] = group.splice(0, reserve);
  }
  const fits = () => Buffer.byteLength(JSON.stringify({ ...fixed, ...chosen })) <= 7900;
  // Never let a long UTF-8 reply displace the question it answered or the
  // latest typed correction. Preserve whole facts, references and times.
  const prose = [...(chosen.history ?? []), ...(chosen.calls ?? [])];
  while (!fits()) {
    const longest = prose
      .flatMap((row) =>
        ["answer", "question", "text"].flatMap((key) => {
          const text = row[key];
          return typeof text === "string" && text.length > 1 ? [{ row, key, text }] : [];
        }),
      )
      .sort((a, b) => Buffer.byteLength(b.text) - Buffer.byteLength(a.text))[0];
    if (!longest) {
      // Even an unexpectedly large record must obey the startup cap.
      if (chosen.facts.pop()) continue;
      throw new Error("Live context metadata exceeds the startup limit");
    }
    const chars = Array.from(longest.text);
    const keep = Math.floor(chars.length / 4);
    longest.row[longest.key] = chars.slice(0, keep).join("") + "…" + chars.slice(chars.length - keep).join("");
  }
  // Fill unused space round-robin, preserving whole older records.
  for (let n = 0; n < Math.max(...Object.values(rows).map((group) => group.length)); n++) {
    for (const [key, group] of Object.entries(rows)) {
      if (n >= group.length) continue;
      chosen[key].push(group[n]);
      if (!fits()) chosen[key].pop();
    }
  }
  chosen.history?.reverse();
  chosen.calls?.reverse();
  return JSON.stringify({ ...fixed, ...chosen });
}

export function liveStartup(
  personality: string,
  context: string,
  voice: VoicePreset,
  speed: number,
  { games = boardGames, startQuestions = false }: { games?: GameContext; startQuestions?: boolean } = {},
) {
  const tools = context ? (JSON.parse(context) as { tools?: string[] }).tools : undefined;
  const opening = startQuestions
    ? "The caller tapped Twenty Questions. Wait for the backend to start the round and relay the opening instructions it sends."
    : "Start by listening quietly. Speak only after the caller speaks.";
  return {
    type: "session.start",
    event_id: randomUUID(),
    session: {
      model: "gpt-live-1.1",
      store: false,
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
      instructions: [
        opening,
        personality,
        interactionGuidance("device-call"),
        `Speak in complete, naturally paced sentences at about ${speed}% of ordinary pace.`,
        "Backchannel policy\nLet pauses and filler pass.",
        "Interruption policy\nWhen interrupted, listen and follow their latest thought.",
        "New records replace the same ID. Ignore facts marked removedMemory.",
        handheldHelpOnCall,
        handheldGameGuidance(games),
        "Delegation policy",
        familyCapabilities.answers.description,
        "Answer simple questions in a sentence or two. Let the answer stand without always asking another question. Skip filler and promises to look things up. Lead with a fact you know well.",
        "Delegate to the backend only for work needing enabled tools, including fresh external information, requested lookups or verification, specific past statements, saved details, lookupRequired records, saves, generated files and projects.",
        "Delegate built-in play requests immediately. Use the activity and the catalog to resolve nicknames. Play ordinary word games in conversation. Do not give a menu or ask for a title when the activity identifies the game. Never promise a launch. Let the device cue local games. For Twenty Questions, delegate every move, stop, exit or replay and relay the returned instructions once.",
        "Ending play keeps the call open. After the result, react briefly and return to conversation. A reveal is optional.",
        "When the caller signs off, asks you to hang up or go to sleep, or sends you back to the home screen, give one short warm goodbye. If they keep talking, say goodnight to someone else, or just finish a game, stay with them.",
        tools?.includes("device_alert") &&
          "Delegate setting, checking, changing or cancelling timers and alarms immediately. A countdown for ten minutes is a timer. Waking up at seven is an alarm. Ask only for a missing time you need. Adjust a running timer to add or subtract time.",
        "Delegate requests to make something (including a new video game), change or stop work, or answer a project question right away. Use the latest conversation to identify the work. Pick reasonable creative details. Handle brainstorming and conversational corrections in chat.",
        "After delegating, wait quietly. Relay verified results, questions or failures once. Starting or steering a project is not delivery.",
        "Backend tools (later permissions replace this list)",
        availableCapabilityGuidance(tools ?? []),
      ]
        .filter(Boolean)
        .join("\n"),
      input: [
        ...(context
          ? [
              {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: "Earlier conversation and records:\n" + boundedLiveContext(context),
                  },
                ],
              },
            ]
          : []),
        { type: "message", role: "developer", content: [{ type: "input_text", text: opening }] },
      ],
      audio: { format: { type: "audio/pcm", rate: 16000 }, output: { voice: openAIVoices[voice] } },
    },
  };
}
