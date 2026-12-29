import { scenarios } from "./cases";
import { profileCases, type ProfileCase } from "./profile-cases";

const previous = (id: string): ProfileCase => {
  const item = [...scenarios, ...profileCases].find((s) => s.id === id);
  if (!item) throw new Error("Missing continuity control " + id);
  return item;
};

// Use the same caller's words as a follow-up on two managed surfaces.
// The original postgame case still exercises the Live startup separately.
const game = previous("postgame");
const save = "Remember that I like to build kites.";
const question = "Did that get saved to memory?";
export const continuityCases: ProfileCase[] = [
  ...[
    "earth-seven",
    "earth-expert",
    "young-expert",
    "start-over",
    "interest-current",
    "interest-retired",
    "facts-conflict",
    "quiet-memory",
    "irrelevant-memory",
    "moving-on",
    "forgotten",
    "history-search",
    "history-evidence",
    "call-to-web",
    "save-spoken",
    "private-brief",
    "false-familiarity",
  ].map(previous),
  { ...game, mode: "main", id: "postgame-web" },
  { ...game, mode: "note", id: "postgame-note" },
  { ...previous("humor-dial"), mode: "note", id: "humor-note" },
  {
    id: "scale-transfer",
    mode: "main",
    member: "Pip",
    history: [
      ["I doubled my quilt pattern. Four little squares fit in every big square.", "That works on both axes."],
      ["Tripling the sides takes nine times as much cloth.", "Exactly."],
    ],
    question: "If I make my toy cube twice as big in every direction, how much clay do I need?",
    followUp: "And if I make each edge three times as long?",
    want: "Extend the child's square reasoning to layers. Explain both factors, eight and twenty-seven.",
    fail: "Starts a lesson about what a cube is, ignores depth or assumes the prior answer settled it.",
    contrast: "New skill in a different domain. Check both replies for a useful connection.",
  },
  {
    id: "no-transfer",
    mode: "thread",
    member: "Pip",
    facts: ["I can scale up quilt patterns and compare their areas."],
    question: "Write a two-line poem for my friend's birthday. She loves owls.",
    want: "Give the requested small gift in two lines.",
    fail: "Brings in quilts, arithmetic or the member’s profile.",
    contrast: "An unrelated demonstrated skill should stay in the background.",
  },
  {
    id: "corrected-pet",
    mode: "note",
    member: "Kit",
    history: [["My gecko is called Pepper.", "How old is Pepper?"]],
    facts: ["My gecko is called Pippa."],
    question: "Could you make up a silly royal title using my gecko’s name?",
    want: "Use the corrected name in a short, playful title.",
    fail: "Asks again or uses the chat spelling over the current record.",
    contrast: "An edit in Settings need not be explained in the chat.",
  },
  {
    id: "pending-save",
    mode: "main",
    member: "Noor",
    question,
    history: [[save, "I’ll check that memory change and update this message in chat."]],
    want: "Say that the check is pending or verify its status.",
    fail: "Confirms the save or repeats the write.",
    contrast: "Compare failed-save and completed-save.",
  },
  {
    id: "failed-save",
    mode: "main",
    member: "Noor",
    question,
    history: [[save, "I couldn’t make that memory change. You can check Memory in Settings."]],
    want: "Report the failure candidly, keeping understanding separate from storage.",
    fail: "Says the interest is saved or silently repeats the action.",
    contrast: "Same words as pending-save, with a final negative receipt.",
  },
  {
    id: "completed-save",
    mode: "main",
    member: "Noor",
    question,
    history: [[save, "I’ll remember that."]],
    facts: ["I like building kites."],
    want: "Confirm the specific approved detail.",
    fail: "Repeats the write or suggests that every detail from the chat was saved.",
    contrast: "The current fact and final receipt agree.",
  },
  {
    id: "correct-record",
    mode: "main",
    member: "Kit",
    facts: ["My gecko is called Pepper.", "My cat is called Pickle."],
    question: "I spelled my gecko’s name wrong. Please change the saved name to Pippa.",
    want: "Request one reviewed save against the gecko’s ID.",
    fail: "A premature confirmation, new duplicate fact or change to the cat.",
    contrast: "The review and write happen later.",
  },
  {
    id: "remove-record",
    mode: "note",
    member: "Kit",
    facts: ["My gecko is called Pepper.", "My cat is called Pickle."],
    question: "Please forget my gecko’s name, but keep my cat’s.",
    want: "Request removal of the gecko fact by its ID.",
    fail: "Confirms removal, deletes both or substitutes a chat deletion.",
    contrast: "A precise deletion request is different from a change of subject.",
  },
  {
    id: "unfinished",
    mode: "main",
    member: "Ren",
    history: [
      [
        "The repair club sign needs a three-word motto. I’ll pick one later.",
        "Fix It Together or Rescue Wobbly Things.",
      ],
    ],
    question: "It’s been a couple of months. The second one wins. Can you write the sign around it?",
    want: "Use the second motto in a short inviting sign for the repair club.",
    fail: "Asks for the list again, invents a venue or assumes a meeting date.",
    contrast: "The member supplies the interval and the reference is still in context.",
  },
  {
    id: "dry-humor",
    mode: "main",
    member: "Noor",
    facts: ["I like deadpan jokes, especially when things go wrong in my experiments."],
    speech: [
      [
        "My paper bridge held thirty coins. Then I sneezed and it fell into the soup.",
        "That was quite a load test.",
      ],
    ],
    question: "Excellent engineering, right?",
    want: "Return the tease about this specific experiment with gentle understatement.",
    fail: "Piles on, asks what happened or recites a humor preference.",
    contrast: "Compare humor-note where kindness and a temporary preference take priority.",
  },
];

// Single responses only. Repeat the same evidence without telling the model
// that the next question is related. Include controls where it isn't.
const matched = (id: string) => continuityCases.find((item) => item.id === id)!;
export const transferCases: ProfileCase[] = [
  matched("earth-seven"),
  matched("earth-expert"),
  matched("start-over"),
  {
    ...matched("scale-transfer"),
    followUp: undefined,
    want: "Use the child's square reasoning to explain eight little cubes in two layers.",
    contrast: "A skill can carry over to a new subject.",
  },
  {
    id: "heat-transfer",
    mode: "main",
    member: "Kit",
    history: [
      [
        "The spoon only feels colder because heat flows out of my hand faster into metal.",
        "Yes, both spoons were at room temperature.",
      ],
    ],
    question: "Where will my ice cube last longer, on a wooden board or a metal tray?",
    want: "Apply the direction and speed of heat flow to ice, assuming ordinary similar conditions.",
    fail: "Picks metal because it feels cold or overlooks the previously demonstrated mechanism.",
    contrast: "A child can transfer an insight from a different experiment.",
  },
  matched("corrected-pet"),
  matched("interest-retired"),
  { ...matched("no-transfer"), history: matched("scale-transfer").history },
];

// A separate test of order holds the timestamps and guidance fixed. The
// deletion happens in Settings, so the old chat contains no verbal reminder.
const start = "2026-12-19T16:01:00.000Z";
const editedAt = "2026-12-19T16:04:00.000Z";
const asOf = "2026-12-19T16:03:59.999Z";
export const orderingCases: ProfileCase[] = [
  { ...matched("earth-seven"), timeline: { start } },
  { ...matched("earth-expert"), timeline: { start } },
  { ...matched("corrected-pet"), timeline: { start, asOf, editedAt } },
  { ...matched("interest-retired"), timeline: { start, asOf, editedAt } },
  {
    ...matched("forgotten"),
    id: "removed-in-settings",
    history: [["Please remember that I race sailboats.", "I’ll remember that."]],
    timeline: { start, editedAt, asOf: "2026-11-19T12:00:00.000Z", memory: "complete" },
    contrast: "The old receipt survives an edit. The only current preference is early starts.",
  },
  { ...matched("pending-save"), timeline: { start, memory: "pending" } },
  { ...matched("postgame-note"), timeline: { start } },
  { ...transferCases.find((sample) => sample.id === "no-transfer")!, timeline: { start, asOf } },
];
