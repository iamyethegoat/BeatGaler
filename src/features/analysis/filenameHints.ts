// BPM and key a producer already wrote in the file's name («Dark 140 Cm», «night_145bpm_F#min», «[150] G#m»). Pure text, no audio.
import { validateBpm, validateMusicKey } from "../../lib/metadataValidation";

export interface FilenameHints {
  bpm: string;
  /** The name says «bpm» next to the number. A bare number may be anything («Area 51»), so it is worth checking against the audio. */
  bpmIsExplicit: boolean;
  key: string;
}

const NUMBER = String.raw`(\d{2,3}(?:\.\d{1,2})?)`;
const BPM_AFTER = new RegExp(String.raw`(?<![\d.])${NUMBER}[ _-]*bpm(?![a-z])`, "i");
const BPM_BEFORE = new RegExp(String.raw`(?<![a-z])bpm[ _:=-]*${NUMBER}(?![\d.])`, "i");
const BARE_NUMBER = new RegExp(String.raw`(?<![\p{L}\d.#])${NUMBER}(?![\p{L}\d%]|\.\d)`, "giu");
/** Bare numbers outside the usual tempos are taken for something else (a year, «808», a track number). */
const BARE_MIN = 60;
const BARE_MAX = 200;

const EDGE = String.raw`(?<![\p{L}\d#])`;
const END = String.raw`(?![\p{L}\d#])`;
const KEY_WORD = new RegExp(String.raw`${EDGE}([A-G])[ _-]?(#|♯|b|♭|sharp|flat)?[ _-]?(major|maj|mayor|minor|menor|min)${END}`, "giu");
/** Case matters here: «Am», «F#m», «Bbm», «cm»; never «AM» or «CM». */
const KEY_SHORT = new RegExp(String.raw`${EDGE}([A-Ga-g])([#♯b♭]?)m${END}`, "gu");
/** Without an accidental or an «m» a letter is just a letter, so a bare major key only counts as «F#» or «Bb». */
const KEY_ACCIDENTAL = new RegExp(String.raw`${EDGE}([A-G])([#♯b♭])${END}`, "gu");

/** Beside the tempo a plain capital is the key too: «146 C», «Am 140». */
const KEY_BESIDE = [new RegExp(String.raw`(?<![\p{L}\d.#])\d{2,3}(?:[ _-]*bpm)?[ _-]+([A-G])(?=[ _-]*(?:$|[)\]([]))`, "gu"), new RegExp(String.raw`${EDGE}([A-G])[ _-]+\d{2,3}(?:[ _-]*bpm)?(?=[ _-]*(?:$|[)\]([]))`, "gu")];
/** «[140]», «[138 a]», «(150 G#m)»: a tempo in brackets says what it is, whatever other numbers the name has. */
const BRACKET = new RegExp(String.raw`[([]\s*${NUMBER}\s*(?:bpm)?(?:[ ,_-]+([A-G])\s*([#♯b♭])?\s*(m|minor|min|menor|major|maj|mayor)?)?\s*(?:,[^)\]]*)?[)\]]`, "iu");

const keyText = (root: string, accidental: string | undefined, minor: boolean): string => {
  const sign = !accidental ? "" : /^(#|♯|sharp)$/i.test(accidental) ? "#" : "b";
  const checked = validateMusicKey(`${root}${sign}${minor ? "m" : ""}`);
  return checked.valid ? checked.normalized : "";
};

const only = (values: string[]): string => {
  const distinct = [...new Set(values.filter(Boolean))];
  return distinct.length === 1 ? distinct[0] : "";
};

/** «am» is also an English word: it counts when the name writes it as a key («Am») beside a number, a bracket or the end, never after «I». */
function shortKeyIsReal(text: string, match: RegExpMatchArray): boolean {
  if (match[2]) return true;
  const before = text.slice(0, match.index);
  const after = text.slice((match.index ?? 0) + match[0].length);
  if (/(^|[^\p{L}])I['’]?[ _]*$/u.test(before)) return false;
  const beside = /[\d([{_-][ _]*$|bpm[ _,|-]*$/i.test(before) || /^[ _,|-]*\d|^[ _]*[)\]}_-]/.test(after);
  if (match[1] === "A" || /[a-g]/.test(match[1])) return beside || (match[1] === "A" && !after.trim());
  return true;
}

export function readFilenameHints(fileName: string): FilenameHints {
  const text = fileName.replace(/\.(mp3|wav)$/i, "").normalize("NFC");

  const bracket = text.match(BRACKET);
  const tempo = validateBpm(bracket?.[1] ?? "");
  const inBracket = bracket && tempo.valid ? bracket : null;
  const explicit = inBracket?.[1] ?? text.match(BPM_AFTER)?.[1] ?? text.match(BPM_BEFORE)?.[1];
  const bare = explicit || !/\p{L}/u.test(text) ? "" : only([...text.matchAll(BARE_NUMBER)].map((m) => m[1]).filter((n) => Number(n) >= BARE_MIN && Number(n) <= BARE_MAX));
  const bpm = validateBpm(explicit ?? bare);

  const key = (inBracket?.[2] && keyText(inBracket[2], inBracket[3], /^m(?!a)/i.test(inBracket[4] ?? "")))
    || only([...text.matchAll(KEY_WORD)].map((m) => keyText(m[1], m[2], /^m[ei]n/i.test(m[3]))))
    || only([...text.matchAll(KEY_SHORT)].filter((m) => shortKeyIsReal(text, m)).map((m) => keyText(m[1], m[2], true)))
    || only([...text.matchAll(KEY_ACCIDENTAL)].map((m) => keyText(m[1], m[2], false)))
    || only(KEY_BESIDE.flatMap((re) => [...text.matchAll(re)].map((m) => keyText(m[1], "", false))));

  return { bpm: bpm.valid ? bpm.normalized : "", bpmIsExplicit: Boolean(explicit) && bpm.valid, key };
}
