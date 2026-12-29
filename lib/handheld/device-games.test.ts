import assert from "node:assert/strict";
import test from "node:test";
import {
  gamesForTalk,
  readGameAction,
  gameReply,
  boardGames,
  gameCatalog,
  gameActions,
  gameSelection,
  deviceProgramCapabilities,
  gameInvitation,
  gameInstructions,
  gameChoice,
} from "./device-games";

const all = { swims: true, hoops: true, questions: true };

test("the available games have distinctive descriptions and one real destination each", () => {
  const descriptions = gameInstructions(all);
  for (const [game, play, program] of [
    ["swims", "play_swims", "sammy_swims"],
    ["hoops", "play_hoops", "sammy_hoops"],
    ["questions", "play_twenty_questions", undefined],
  ] as const) {
    const action = gameSelection(game, all).action;
    assert.equal(action, play);
    assert.ok(descriptions.includes(play));
    const reply = gameReply(action!);
    assert.equal(reply.program, program);
    assert.equal(!!reply.startRound, !program);
    const restricted = { ...all, [game]: false };
    assert.equal(gameSelection(game, restricted).action, undefined);
    assert.equal(readGameAction(play, restricted), undefined);
    assert.ok(!gameInstructions(restricted).includes(play));
  }
  assert.match(descriptions, /baskets/);
  assert.match(descriptions, /swim game/);
  assert.match(descriptions, /guessing game/);
  assert.equal(readGameAction("play_chess", all), undefined);
});

test("only advertised programs on a board with playback acknowledgement can be selected", () => {
  assert.deepEqual(deviceProgramCapabilities("sammy_swims, sammy_hoops", true), { swims: true, hoops: true });
  assert.deepEqual(deviceProgramCapabilities("sammy_swims", false), { swims: false, hoops: false });
  assert.deepEqual(deviceProgramCapabilities("other", true), { swims: false, hoops: false });
  assert.equal(gameCatalog({ swims: false, questions: false }).length, 0);
  assert.equal(gameChoice(boardGames).prompt, undefined);
  assert.deepEqual(gameChoice({ hoops: true, swims: false, questions: false }).prompt, { offered: "hoops" });
  const prompt = gameChoice(all).prompt!;
  assert.deepEqual(gameInvitation(prompt, all), { choices: ["hoops", "swims", "questions"] });
  assert.equal(gameInvitation({ offered: "hoops" }, { ...all, hoops: false }), undefined);
});

test("only a played app invitation issues a single-use confirmation for that game", () => {
  let last: { answer: string } | undefined;
  const available = gamesForTalk(true, true, () => last, true);
  last = { answer: "Do you want to play Sammy Swims?" };
  assert.equal(available()?.offered, undefined, "free-form conversation does not grant a launch");
  last = { answer: gameReply("offer_swims").receipt! };
  const turn = available(true);
  assert.equal(turn?.offered, "swims");
  assert.ok(gameActions(turn).includes("accept_swims"));
  assert.equal(gameReply("accept_swims").program, "sammy_swims");
  assert.equal(readGameAction("accept_hoops", turn), undefined);
  assert.equal(readGameAction("accept_swims", available()), undefined);
  last = { answer: gameReply("decline_swims").receipt! };
  assert.equal(available(true)?.declined, "swims");
  assert.equal(available()?.declined, undefined);
});
