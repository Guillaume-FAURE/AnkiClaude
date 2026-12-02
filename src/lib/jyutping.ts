/**
 * Reference Jyutping readings from a local dictionary (to-jyutping, by CanCLID,
 * built on the rime-cantonese / words.hk data). It ships with the app and is
 * loaded only for Cantonese decks, so the AI gets real readings instead of
 * inventing them, and the user sees a warning when a proposal disagrees.
 */

/** The part of to-jyutping we use; lets tests pass a small fake. */
export interface JyutpingDict {
  getJyutpingCandidates: (s: string) => [string, string[]][];
  getJyutpingText: (s: string) => string;
}

/** Where the readings come from, shown next to every reading the app checks. */
export const DICT_SOURCE = {
  name: 'to-jyutping (CanCLID)',
  url: 'https://github.com/CanCLID/to-jyutping',
};

/** A page where the user can check a word themselves. */
export function lookupUrl(word: string): string {
  return `https://en.wiktionary.org/wiki/${encodeURIComponent(word.trim())}`;
}

let loading: Promise<JyutpingDict> | null = null;

/** Loads the dictionary (≈ 270 KB compressed) on first use. */
export function loadJyutping(): Promise<JyutpingDict> {
  loading ??= import('to-jyutping').then((m) => m.default).catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

const HAN = /\p{Script=Han}/u;

export function hanChars(text: string): string[] {
  return Array.from(text).filter((c) => HAN.test(c));
}

/** Known readings of each distinct Chinese character, most likely first. */
export function charReadings(dict: JyutpingDict, text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of hanChars(text)) {
    if (out.has(c)) continue;
    out.set(c, dict.getJyutpingCandidates(c)[0]?.[1] ?? []);
  }
  return out;
}

/** The dictionary's reading of a whole word, taking context into account ('' when unknown). */
export function wordReading(dict: JyutpingDict, word: string): string {
  if (!hanChars(word).length) return '';
  return dict.getJyutpingText(word).trim();
}

export interface ReadingIssue {
  char: string;
  given: string;
  known: string[];
}

export interface ReadingCheck {
  /** False when the syllables cannot be paired with the characters. */
  aligned: boolean;
  issues: ReadingIssue[];
}

/**
 * Compares a Jyutping transcription with the dictionary, character by character.
 * Characters the dictionary does not know are never reported.
 */
export function checkReading(dict: JyutpingDict, word: string, pronunciation: string): ReadingCheck {
  const chars = hanChars(word);
  const syllables = pronunciation
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!chars.length || !syllables.length) return { aligned: true, issues: [] };
  if (chars.length !== syllables.length) return { aligned: false, issues: [] };
  const readings = charReadings(dict, word);
  const issues = chars.flatMap((char, i) => {
    const known = readings.get(char) ?? [];
    return known.length && !known.includes(syllables[i]) ? [{ char, given: syllables[i], known }] : [];
  });
  return { aligned: true, issues };
}

/**
 * The dictionary's version of a transcription: each unknown syllable replaced by
 * the character's most common reading. Null when the dictionary agrees or cannot tell.
 */
export function dictionaryReading(dict: JyutpingDict, word: string, pronunciation: string): string | null {
  const check = checkReading(dict, word, pronunciation);
  if (!check.aligned) {
    const whole = wordReading(dict, word);
    const known = whole && hanChars(word).every((c) => (charReadings(dict, c).get(c) ?? []).length);
    return known && whole !== pronunciation.trim() ? whole : null;
  }
  if (!check.issues.length) return null;
  const chars = hanChars(word);
  const syllables = pronunciation.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return syllables
    .map((s, i) => check.issues.find((issue) => issue.char === chars[i] && issue.given === s)?.known[0] ?? s)
    .join(' ');
}

/** One line per problem, in French, for the proposals shown in the chat. */
export function describeIssues(check: ReadingCheck): string[] {
  if (!check.aligned) return ['Le nombre de syllabes ne correspond pas au nombre de caractères.'];
  return check.issues.map(
    (i) => `${i.char} : « ${i.given} » n’est pas une lecture connue du dictionnaire (${i.known.join(', ')}).`,
  );
}

/**
 * Reference readings to put in the prompt: every Chinese character of the given
 * texts with its known readings, e.g. "唞 : tau2".
 */
export function referenceBlock(dict: JyutpingDict, texts: string[]): string {
  const readings = charReadings(dict, texts.join(' '));
  const lines = [...readings].filter(([, r]) => r.length).map(([c, r]) => `${c} : ${r.join(' / ')}`);
  if (!lines.length) return '';
  return (
    `Lectures de référence du dictionnaire ${DICT_SOURCE.name}, la plus courante en premier :\n` +
    lines.join('\n')
  );
}
