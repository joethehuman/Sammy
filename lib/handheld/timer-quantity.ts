import { spokenWords, withoutClosing } from "./spoken-request";

// A deliberately small numeric grammar. It knows nothing about whether the
// speaker wants a timer. Complex quantities belong to the household model.
const numbers = new Map<string, number>();
"zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
  .split(" ")
  .forEach((word, i) => numbers.set(word, i));
"twenty thirty forty fifty sixty seventy eighty ninety"
  .split(" ")
  .forEach((word, i) => numbers.set(word, 20 + i * 10));
const units = new Map([
  ["second", 1],
  ["minute", 60],
  ["hour", 3600],
]);

export function timerQuantity(text: string) {
  // Do not silently discard another quantity, a decimal or part of a
  // fraction. A single cardinal and a whole unit are sufficient here.
  if (
    /[\p{N}][.,:]\p{N}|[./]\d|[/½¼¾]|[-−]\d|\b(half|quarter|hundred|thousand|million|point|minus|negative)\b/iu.test(
      text,
    )
  )
    return;
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  let amount: number | undefined;
  let seconds: number | undefined;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const number = /^\d+$/.test(word) ? Number(word) : numbers.get(word);
    if (number !== undefined) {
      if (amount !== undefined || seconds !== undefined) return;
      amount = number;
      continue;
    }
    const scale = units.get(word.replace(/s$/, ""));
    if (scale) {
      if (!amount || seconds !== undefined) return;
      seconds = amount * scale;
      amount = undefined;
    } else if (amount !== undefined || /\p{N}/u.test(word)) return;
  }
  if (seconds && !amount && Number.isSafeInteger(seconds) && seconds <= 86400) return seconds;
}

// A reply must be just the quantity, optionally a preposition and closing
// courtesy. Never strip an opening correction or ignore a second clause.
export function durationAnswer(text: string) {
  if (/[^\p{L}\p{N}\s,.!]/u.test(text)) return;
  const words = withoutClosing(spokenWords(text));
  const match = /^(?:for )?\S+ (second|minute|hour)s?$/.exec(words);
  const seconds = match && timerQuantity(text);
  if (!seconds) return;
  const unit = match[1],
    amount = seconds / units.get(unit)!;
  return { seconds, label: amount + " " + unit + (amount === 1 ? "" : "s") };
}
