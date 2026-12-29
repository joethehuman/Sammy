import type { GameAction } from "./handheld/device-games";
import { isAssetRef, type AssetRef } from "./asset-reference";
import { isPdfOperation, isPhotoOperation } from "./asset-operations";
import { familyAnswerLimit, familySafeText, isFamilyAnswer } from "./family-policy";
import { recipeAnswer, recipeVariations, type RecipeVariation } from "./family-recipe";
import { uuid } from "./household";
import { requestedOutput, workspaceOutputs } from "./workspace-files";

type Rule<T> = { description: string; accepts(value: unknown): value is T };
type Fields = Record<string, Rule<unknown>>;
type Value<R> = R extends Rule<infer T> ? T : never;

function action<R extends Fields, O extends Fields>(
  required: R,
  optional: O,
  check?: (value: Record<string, unknown>) => string | undefined,
) {
  return { required, optional, check };
}

function text(limit: number) {
  return {
    description: `text up to ${limit} characters`,
    accepts: (value: unknown): value is string => familySafeText(value, limit),
  };
}

const boolean: Rule<boolean> = {
  description: "boolean",
  accepts: (value): value is boolean => typeof value === "boolean",
};
const integer: Rule<number> = {
  description: "integer",
  accepts: (value): value is number => Number.isSafeInteger(value),
};
const identifier: Rule<string> = {
  description: "exact UUID",
  accepts: (value): value is string => typeof value === "string" && uuid.test(value),
};
const assetRef: Rule<AssetRef> = {
  description: "exact ref from selectedAsset, recentAssets or an asset lookup",
  accepts: isAssetRef,
};
const positive: Rule<number> = {
  description: "positive whole number",
  accepts: (value): value is number => Number.isSafeInteger(value) && Number(value) > 0,
};
const projectOutput: Rule<string> = {
  description: workspaceOutputs.join(" | "),
  accepts: (value): value is string => requestedOutput(value) !== null,
};
const lines: Rule<string[]> = {
  description: "list of text lines",
  accepts: (value): value is string[] =>
    Array.isArray(value) && value.length <= 30 && value.every((line) => familySafeText(line, 500)),
};
const answer: Rule<string> = {
  description: `answer text up to ${familyAnswerLimit} characters`,
  accepts: isFamilyAnswer,
};
const variations: Rule<RecipeVariation[]> = {
  description: "list of {name: text, ingredients: list of measured additions}",
  accepts: recipeVariations,
};
const object: Rule<Record<string, unknown>> = {
  description: "arguments object as described for the selected tool",
  accepts: (value): value is Record<string, unknown> =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    JSON.stringify(value).length <= 48_000,
};
const blankOrBody: Rule<string> = {
  description: "printable content or empty for an art-only request",
  accepts: (value): value is string => value === "" || familySafeText(value, 6000),
};

function oneOf<const T extends readonly string[]>(...values: T): Rule<T[number]> {
  return {
    description: values.join(" | "),
    accepts: (value): value is T[number] => typeof value === "string" && values.includes(value),
  };
}

const title = text(180);
const illustrations = oneOf("none", "original", "new");
const visual = { title, prompt: text(1200) };
const actions = {
  say: action({ text: answer }, {}),
  refresh_context: action({}, {}),
  retry_project: action({}, {}),
  cancel_media: action({ replyId: identifier }, {}),
  private_context: action({}, {}),
  recall_search: action(
    { query: text(256) },
    { scope: oneOf("conversation", "saved", "both", "games", "history", "memories"), alternatives: text(512) },
  ),
  recall_read: action({ id: identifier, record: oneOf("reply", "saved", "member", "speech", "memory") }, {}),
  asset_search: action({ query: text(256) }, { assetKind: oneOf("image", "pdf", "file", "game", "note") }),
  asset_inspect: action({ assetRef }, { page: positive, visual: boolean }),
  asset_versions: action({ assetRef }, { before: positive }),
  edit_photo: action(
    {
      assetRef,
      operation: { description: "photo operation described by edit_photo", accepts: isPhotoOperation },
    },
    {},
  ),
  edit_pdf: action(
    { assetRef, operation: { description: "PDF operation described by edit_pdf", accepts: isPdfOperation } },
    {},
  ),
  search: action({ query: text(256) }, {}),
  read: action({ url: text(2000) }, {}),
  location: action({}, { locationMode: oneOf("home"), forContext: boolean }),
  weather: action({}, { city: text(120), locationMode: oneOf("home") }),
  memory: action(
    {},
    { text: text(400), source: oneOf("explicit"), operation: oneOf("save", "remove"), replaces: identifier },
    (value) =>
      !value.operation && !value.text
        ? "Specify the requested operation."
        : value.operation === "remove" && !value.replaces
          ? "Identify the exact memory or ask which one."
          : undefined,
  ),
  note: action({}, { title, assetRef, text: text(6000), replyId: identifier, excerpt: text(6000) }, (value) =>
    value.excerpt !== undefined && value.replyId === undefined
      ? "excerpt needs replyId"
      : value.text !== undefined && value.replyId !== undefined
        ? "use text or replyId"
        : undefined,
  ),
  generate_image: action(visual, {}),
  find_image: action(visual, {}),
  recipe: action(
    { title, ingredients: lines, steps: lines },
    {
      assetRef,
      description: text(250),
      variations,
      printable: boolean,
      alsoSaveNote: text(500),
      prompt: text(1200),
    },
    (value) => (recipeAnswer(value) ? undefined : "ingredients and steps must form a complete recipe"),
  ),
  pdf: action({ title }, { text: blankOrBody, prompt: text(1200), assetRef, illustrations }, (value) =>
    value.text || value.prompt || value.assetRef
      ? undefined
      : "include printable text, the selected photo ref or an illustration prompt",
  ),
  device_alert: action(
    { target: oneOf("timer", "alarm"), operation: oneOf("set", "replace", "adjust", "cancel", "status") },
    { seconds: integer, clock: text(5), day: oneOf("today", "tomorrow", "next") },
    (value) =>
      value.operation === "adjust" &&
      (value.target !== "timer" || typeof value.seconds !== "number" || value.seconds === 0)
        ? "adjust a timer using signed seconds to add or subtract"
        : undefined,
  ),
  project: action(
    {},
    {
      title: text(80),
      brief: text(2000),
      acknowledgement: text(240),
      threadId: identifier,
      artworkId: identifier,
      assetRef,
      reviseAsset: boolean,
      output: projectOutput,
      operation: oneOf("status", "cancel", "fork", "restore"),
      answerOnly: boolean,
      newProject: boolean,
      separateFile: boolean,
      threadOnly: boolean,
      useFiles: boolean,
      illustrations,
    },
    (value) =>
      (value.operation === "fork" || value.operation === "restore") &&
      (!value.assetRef ||
        value.threadId ||
        value.threadOnly ||
        value.answerOnly ||
        (value.operation === "restore" && value.newProject))
        ? "Choose an exact saved version by assetRef alone for a copy or restore."
        : undefined,
  ),
  workspace: action({}, {}),
  google_action: action({ tool: text(100) }, { arguments: object, argumentsJson: text(48_000) }, (value) => {
    if (value.arguments !== undefined && value.argumentsJson === undefined) return;
    if (value.arguments === undefined && typeof value.argumentsJson === "string") {
      try {
        if (object.accepts(JSON.parse(value.argumentsJson))) return;
      } catch {
        /* Report the field name only. */
      }
    }
    return "include one valid arguments object";
  }),
  google_result: action({ actionId: identifier }, {}),
};

type Kind = keyof typeof actions;
type Decision<K extends Kind> = { kind: K } & {
  [P in keyof (typeof actions)[K]["required"]]: Value<(typeof actions)[K]["required"][P]>;
} & { [P in keyof (typeof actions)[K]["optional"]]?: Value<(typeof actions)[K]["optional"][P]> };
export type PrimaryDecision = { [K in Kind]: Decision<K> }[Kind] | { kind: GameAction };

function knownKind(kind: string): kind is Kind {
  return Object.hasOwn(actions, kind);
}

export function actionShapes(enabled: readonly string[]) {
  const allowed = (kind: Kind, field: string) => {
    // The worker extracts from member words. Keep old pending actions
    // readable while asking new decisions for only intent and a target.
    if (kind === "memory" && (field === "text" || field === "source")) return false;
    if (kind === "recipe" && (field === "printable" || field === "alsoSaveNote"))
      return enabled.includes("pdf");
    if ((kind === "recipe" || kind === "pdf") && field === "prompt")
      return enabled.includes("pdf") && enabled.includes("generate_image");
    return true;
  };
  return Object.fromEntries(
    enabled.filter(knownKind).map((kind) => {
      const { required, optional } = actions[kind];
      return [
        kind,
        Object.fromEntries([
          ...Object.entries(required).map(([key, rule]) => [key, rule.description]),
          ...Object.entries(optional)
            .filter(([key]) => allowed(kind, key))
            .map(([key, rule]) => [key + "?", rule.description]),
        ]),
      ];
    }),
  );
}

export function parsePrimaryAction(
  raw: string,
  enabled?: readonly string[],
): { decision: PrimaryDecision } | { problem: string } {
  const input = raw.trim();
  if (!/^(?:[\[{]|```)/u.test(input)) {
    return isFamilyAnswer(input)
      ? { decision: { kind: "say", text: input } }
      : { problem: "Return a complete answer or action." };
  }
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(input.replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, ""));
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") throw new Error();
    value = parsed as Record<string, unknown>;
  } catch {
    return { problem: "Return one complete JSON action." };
  }
  const { kind } = value;
  if (typeof kind !== "string" || (enabled && !enabled.includes(kind)))
    return { problem: "Choose an enabled action." };
  if (!knownKind(kind)) {
    return enabled?.includes(kind) && Object.keys(value).length === 1
      ? { decision: { kind: kind as GameAction } }
      : { problem: "Choose a known action with its matching fields." };
  }
  const { required, optional, check } = actions[kind];
  if (
    Object.keys(value).some(
      (key) => key !== "kind" && !Object.hasOwn(required, key) && !Object.hasOwn(optional, key),
    )
  )
    return { problem: "Use only the fields listed for the action." };
  for (const [key, rule] of Object.entries(required))
    if (!rule.accepts(value[key])) return { problem: `Supply a valid ${key} field.` };
  for (const [key, rule] of Object.entries(optional))
    if (Object.hasOwn(value, key) && !rule.accepts(value[key]))
      return { problem: `Correct or omit the optional ${key} field.` };
  const problem = check?.(value);
  return problem ? { problem } : { decision: value as PrimaryDecision };
}
