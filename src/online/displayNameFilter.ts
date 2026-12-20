/**
 * Display-name content filter: normalize evasions, then match a curated
 * English and Spanish profanity/slur blocklist. Rejection copy never repeats
 * the offending word.
 */

export const DISPLAY_NAME_NOT_ALLOWED_MESSAGE =
  "That display name isn't allowed. Please pick another.";

export type DisplayNameFilterDecision = {
  allowed: boolean;
  reason?: string;
};

/** Innocent words that contain blocked substrings (Scunthorpe problem). */
const ALLOWLIST = new Set([
  "assassin",
  "assassinate",
  "bass",
  "butter",
  "button",
  "class",
  "classic",
  "classify",
  "cocktail",
  "cocktails",
  "grape",
  "grapes",
  "grass",
  "hello",
  "pass",
  "passed",
  "passenger",
  "scunthorpe",
  "shell",
  "shells",
  "shitake",
  "shiitake",
]);

/**
 * Whole-token terms. Short words stay here so "classic" is not flagged for
 * containing a three-letter substring.
 */
const BLOCKED_TOKENS = new Set([
  // English
  "anal",
  "anus",
  "arse",
  "ass",
  "asses",
  "asshole",
  "bastard",
  "bitch",
  "bitches",
  "blowjob",
  "bollocks",
  "boner",
  "boob",
  "boobs",
  "clit",
  "cock",
  "cocks",
  "coon",
  "coons",
  "crap",
  "cum",
  "cunt",
  "cunts",
  "damn",
  "dick",
  "dicks",
  "dildo",
  "dyke",
  "fag",
  "faggot",
  "fags",
  "fock",
  "fuck",
  "fucked",
  "fucker",
  "fuckers",
  "fuckin",
  "fucking",
  "fucks",
  "goddamn",
  "handjob",
  "hell",
  "homo",
  "jackass",
  "jizz",
  "kike",
  "kikes",
  "nazi",
  "nigga",
  "niggas",
  "nigger",
  "niggers",
  "penis",
  "piss",
  "pissed",
  "porn",
  "prick",
  "pussy",
  "queer",
  "rape",
  "raped",
  "rapist",
  "retard",
  "retarded",
  "sex",
  "shit",
  "shits",
  "shitty",
  "slut",
  "sluts",
  "spic",
  "spick",
  "tit",
  "tits",
  "twat",
  "vagina",
  "wank",
  "wanker",
  "whore",
  "whores",
  // Spanish
  "boludo",
  "cabron",
  "cabrona",
  "cabrones",
  "carajo",
  "chinga",
  "chingada",
  "chingado",
  "chingar",
  "chingatumadre",
  "cojones",
  "cono",
  "culero",
  "gilipollas",
  "hijodeputa",
  "hijoputa",
  "hijueputa",
  "joder",
  "jodido",
  "malparido",
  "marica",
  "maricon",
  "maricona",
  "maricones",
  "mierda",
  "pelotudo",
  "pendeja",
  "pendejo",
  "pendejos",
  "pija",
  "pinche",
  "polla",
  "puta",
  "putas",
  "puto",
  "putos",
  "verga",
  "zorra",
]);

/**
 * Terms matched inside a compacted token or name. Mild or short words stay
 * whole-token only so names like "hello" and "classic" are not flagged.
 */
const BLOCKED_SUBSTRINGS = [
  "asshole",
  "bastard",
  "bitch",
  "blowjob",
  "chingatumadre",
  "faggot",
  "fuck",
  "gilipollas",
  "handjob",
  "hijodeputa",
  "hijueputa",
  "maricon",
  "motherfuck",
  "nigga",
  "nigger",
  "pussy",
  "shit",
  "slut",
  "whore",
  "cunt",
].sort((a, b) => b.length - a.length);

const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic lookalikes
  а: "a",
  А: "a",
  в: "b",
  В: "b",
  е: "e",
  Е: "e",
  ё: "e",
  Ё: "e",
  к: "k",
  К: "k",
  м: "m",
  М: "m",
  н: "h",
  Н: "h",
  о: "o",
  О: "o",
  р: "p",
  Р: "p",
  с: "c",
  С: "c",
  т: "t",
  Т: "t",
  у: "y",
  У: "y",
  х: "x",
  Х: "x",
  і: "i",
  І: "i",
  ї: "i",
  Ї: "i",
  ј: "j",
  Ј: "j",
  ѕ: "s",
  Ѕ: "s",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  ь: "b",
  г: "r",
  п: "n",
  // Greek lookalikes
  α: "a",
  Α: "a",
  β: "b",
  Β: "b",
  ε: "e",
  Ε: "e",
  ι: "i",
  Ι: "i",
  κ: "k",
  Κ: "k",
  ο: "o",
  Ο: "o",
  ρ: "p",
  Ρ: "p",
  τ: "t",
  Τ: "t",
  υ: "u",
  Υ: "u",
  χ: "x",
  Χ: "x",
  ν: "v",
  // Fullwidth digits handled separately
};

const LEETSPEAK: Record<string, string> = {
  "0": "o",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  $: "s",
  "@": "a",
  "!": "i",
};

const EXTRA_INVISIBLE_CODE_POINTS = new Set([
  0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d,
]);

/**
 * Strip format, zero-width, and other invisible characters so they cannot
 * hide a blocked word or sneak past the allowed-character check.
 */
export function stripInvisibleNameChars(name: string): string {
  let result = "";
  for (const char of name.replace(/\p{Cf}/gu, "")) {
    const code = char.codePointAt(0) ?? 0;
    if (EXTRA_INVISIBLE_CODE_POINTS.has(code)) continue;
    result += char;
  }
  return result;
}

export function moderateDisplayName(name: string): DisplayNameFilterDecision {
  if (isDisplayNameBlocked(name)) {
    return { allowed: false, reason: DISPLAY_NAME_NOT_ALLOWED_MESSAGE };
  }
  return { allowed: true };
}

export function isDisplayNameAllowed(name: string): boolean {
  return !isDisplayNameBlocked(name);
}

export function isDisplayNameBlocked(name: string): boolean {
  if (typeof name !== "string" || !name.trim()) return false;
  for (const form of moderationForms(name)) {
    if (formIsBlocked(form)) return true;
  }
  return false;
}

function formIsBlocked(form: string): boolean {
  const compacted = compactLetters(form);
  if (!compacted) return false;
  if (ALLOWLIST.has(compacted)) return false;

  const tokens = form.split(/[^a-z0-9]+/).filter(Boolean);
  const collapsedTokens = tokens.map((token) => collapseRepeats(mapLeet(token, "i", "o")));

  for (const token of [...tokens, ...collapsedTokens, compacted, collapseRepeats(compacted)]) {
    if (!token || ALLOWLIST.has(token)) continue;
    if (BLOCKED_TOKENS.has(token)) return true;
    if (containsBlockedSubstring(token)) return true;
  }

  // "f u c k" / "s h i t": every token is a single letter or digit.
  if (tokens.length >= 3 && tokens.every((token) => token.length === 1)) {
    const joined = tokens.join("");
    if (ALLOWLIST.has(joined)) return false;
    if (BLOCKED_TOKENS.has(joined) || containsBlockedSubstring(joined)) return true;
    const collapsed = collapseRepeats(joined);
    if (BLOCKED_TOKENS.has(collapsed) || containsBlockedSubstring(collapsed)) return true;
  }

  return false;
}

function containsBlockedSubstring(value: string): boolean {
  if (ALLOWLIST.has(value)) return false;
  for (const term of BLOCKED_SUBSTRINGS) {
    if (value.includes(term)) return true;
  }
  return false;
}

function moderationForms(name: string): string[] {
  const stripped = stripInvisibleNameChars(name);
  const decomposed = stripped.normalize("NFKD").replace(/\p{M}/gu, "");
  const homoglyphFolded = mapHomoglyphs(decomposed).toLowerCase();
  const leetIo = mapLeet(homoglyphFolded, "i", "o");
  const leetLo = mapLeet(homoglyphFolded, "l", "o");
  const leetIu = mapLeet(homoglyphFolded, "i", "u");
  const leetLu = mapLeet(homoglyphFolded, "l", "u");
  const forms = new Set<string>();
  for (const base of [homoglyphFolded, leetIo, leetLo, leetIu, leetLu]) {
    forms.add(base);
    forms.add(collapseRepeats(base));
    forms.add(compactLetters(base));
    forms.add(collapseRepeats(compactLetters(base)));
  }
  return [...forms];
}

function mapHomoglyphs(value: string): string {
  let result = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0xff01 && code <= 0xff5e) {
      result += String.fromCodePoint(code - 0xfee0);
      continue;
    }
    result += HOMOGLYPHS[char] ?? char;
  }
  return result;
}

function mapLeet(value: string, oneAs: "i" | "l", zeroAs: "o" | "u"): string {
  let result = "";
  for (const char of value) {
    if (char === "1") {
      result += oneAs;
      continue;
    }
    if (char === "0") {
      result += zeroAs;
      continue;
    }
    result += LEETSPEAK[char] ?? char;
  }
  return result;
}

function collapseRepeats(value: string): string {
  return value.replace(/(.)\1{2,}/g, "$1");
}

function compactLetters(value: string): string {
  return value.replace(/[^a-z0-9]+/g, "");
}
