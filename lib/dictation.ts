// The browser and handheld use mono PCM16. A byte limit also bounds duration.
export const dictationSeconds = 90;
export const dictationSampleRate = 16_000;
export const dictationMaxBytes = dictationSeconds * dictationSampleRate * 2;

export function appendDictation(draft: string, words: string) {
  return draft + (draft && !/\s$/u.test(draft) ? " " : "") + words.trim();
}
