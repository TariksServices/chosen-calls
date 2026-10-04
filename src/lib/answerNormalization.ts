/**
 * Deterministic answer normalization (2026-08-29) — mechanical
 * find-and-replace rules applied to two lead fields after extraction,
 * before storage. NO model involvement, by hard design constraint: an
 * LLM asked to "clean up" an answer can rewrite it wholesale (the
 * "Tarik" -> "Tariq" class of failure); a regex whitelist structurally
 * cannot touch anything outside its patterns. Every rule here fails
 * OPEN — when text doesn't confidently match a pattern, it passes
 * through verbatim, which is always a correct (if unpolished) answer.
 *
 * Scope, deliberately narrow (operator-approved 2026-08-29):
 *   - normalizePropertyRequirements: spelled-out numbers to digits,
 *     ONLY when glued to a home-feature word ("three bedroom" ->
 *     "3 bedroom", "two and a half bath" -> "2.5 bath"). The caller's
 *     unit words are kept exactly ("bedroom" stays "bedroom" — digits
 *     only, no rewording). "Family of four" stays untouched: "four"
 *     isn't attached to a feature word.
 *   - normalizeBudget: K/M magnitude inference for the budget field
 *     only ("300 to 350" -> "$300K to $350K", "1.2" -> "$1.2M",
 *     "three hundred thousand" -> "$300K"). Monthly amounts (rent) are
 *     never touched.
 *   - indicatesExplicitShortWindow: urgency detector for a caller-
 *     stated move window of a month or less WITH a number in it
 *     ("30 days", "in 3 weeks", "within a month") — feeds
 *     buyerSellerWordsIndicateUrgent, same own-words evidence standard.
 *
 * The raw transcript remains the untouched word-for-word record; these
 * rules shape only the structured lead columns and what's derived from
 * them (SMS, dashboard).
 */

// ---------------------------------------------------------------------------
// Spelled-number parsing (shared by all three rules)
// ---------------------------------------------------------------------------

const ONES: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
};

const TEENS: Record<string, number> = {
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const ALL_NUMBER_WORDS: Record<string, number> = { ...ONES, ...TEENS, ...TENS };

// Longest alternatives first so "nineteen" wins over "nine" etc.
const NUMBER_WORD_ALTERNATION = Object.keys(ALL_NUMBER_WORDS)
  .sort((a, b) => b.length - a.length)
  .join("|");

// A "small number" as spoken: a tens word optionally compounded with a
// ones word ("twenty-one", "twenty one"), or a teens/ones word alone.
const SMALL_NUMBER_PATTERN = `(?:${Object.keys(TENS).join("|")})(?:[\\s-](?:${Object.keys(ONES).join("|")}))?|(?:${Object.keys(TEENS).join("|")})|(?:${Object.keys(ONES).join("|")})`;

// Parses a spelled span like "three hundred and fifty" / "twenty-one" /
// "fifty" into its value, or null when the token sequence doesn't form
// a valid cardinal (e.g. "three fifty" — ones followed by tens is not
// grammatical; the caller of this function leaves such spans verbatim).
function parseSpelledCardinal(phrase: string): number | null {
  const tokens = phrase
    .toLowerCase()
    .split(/[\s-]+/)
    .filter((t) => t !== "" && t !== "and");
  if (tokens.length === 0) return null;
  let total = 0;
  let i = 0;
  // Optional leading "<ones> hundred".
  if (tokens.length >= 2 && tokens[1] === "hundred") {
    const hundreds = ONES[tokens[0]];
    if (hundreds === undefined) return null;
    total = hundreds * 100;
    i = 2;
  }
  if (i < tokens.length) {
    const t = tokens[i];
    if (TENS[t] !== undefined) {
      total += TENS[t];
      i += 1;
      if (i < tokens.length) {
        const u = ONES[tokens[i]];
        if (u === undefined) return null;
        total += u;
        i += 1;
      }
    } else if (TEENS[t] !== undefined || ONES[t] !== undefined) {
      total += TEENS[t] ?? ONES[t];
      i += 1;
    } else {
      return null;
    }
  }
  return i === tokens.length && total > 0 ? total : null;
}

// ---------------------------------------------------------------------------
// Rule A — property requirements: digits, only next to a feature word
// ---------------------------------------------------------------------------

// The home-feature words a number may be glued to. Matching keeps the
// caller's word exactly as spoken — only the number changes.
const FEATURE_WORD_PATTERN =
  "(?:bed(?:room)?s?|bath(?:room)?s?|(?:car[\\s-]+)?garages?|stor(?:y|ies)|floors?|acres?|levels?|units?)";

// "three bedroom" / "two and a half bath" / "twenty-one units" — a
// spelled small number (optionally "and a half"), then its separator,
// then a feature word.
const SPELLED_FEATURE_REGEX = new RegExp(
  `\\b(${SMALL_NUMBER_PATTERN})(\\s+and\\s+a\\s+half)?([\\s-]+)(${FEATURE_WORD_PATTERN})\\b`,
  "gi"
);

// "3 and a half bath" — digits with a spoken half.
const DIGIT_HALF_FEATURE_REGEX = new RegExp(
  `\\b(\\d+)\\s+and\\s+a\\s+half([\\s-]+)(${FEATURE_WORD_PATTERN})\\b`,
  "gi"
);

export function normalizePropertyRequirements(text: string | null): string | null {
  if (text === null) return null;
  let out = text.replace(SPELLED_FEATURE_REGEX, (match, num: string, half: string | undefined, sep: string, unit: string) => {
    const value = parseSpelledCardinal(num);
    if (value === null) return match;
    return `${value}${half !== undefined ? ".5" : ""}${sep}${unit}`;
  });
  out = out.replace(DIGIT_HALF_FEATURE_REGEX, "$1.5$2$3");
  return out;
}

// ---------------------------------------------------------------------------
// Rule B — budget: K/M magnitude inference (budget field ONLY)
// ---------------------------------------------------------------------------

// A monthly figure is rent, not a purchase budget — "$2000 a month"
// must never grow a K. Any per-month language disables the whole rule.
const MONTHLY_LANGUAGE = /\b(?:(?:a|per|each|every)\s+month|monthly)\b|\/\s*mo(?:nth)?\b/i;

// A spelled span worth converting to digits inside a budget answer:
// number words chained with spaces/hyphens/"and", optionally through
// "hundred" ("three hundred and fifty"). Spans that fail to parse as a
// real cardinal (e.g. "three fifty") are left verbatim.
const SPELLED_SPAN_REGEX = new RegExp(
  `\\b(?:${NUMBER_WORD_ALTERNATION})(?:(?:[\\s-]|\\s+and\\s+)+(?:${NUMBER_WORD_ALTERNATION}|hundred))*\\b`,
  "gi"
);

export function normalizeBudget(text: string | null): string | null {
  if (text === null) return null;
  if (MONTHLY_LANGUAGE.test(text)) return text;

  // 1. Spelled numbers -> digits ("three hundred and fifty" -> "350").
  let out = text.replace(SPELLED_SPAN_REGEX, (match) => {
    const value = parseSpelledCardinal(match);
    return value === null ? match : String(value);
  });

  // 2. "half a million" -> "$500K" FIRST (review pass 7: without this,
  //    the bare "a million" rule below turned the common budget phrase
  //    "half a million" into the garbled "half $1M"), then bare
  //    "a million" -> "$1M" (before the generic magnitude pass).
  out = out.replace(/\bhalf\s+a\s+million\b/gi, "$$500K");
  out = out.replace(/\ba\s+million\b/gi, "$1M");

  // 3. Explicit magnitude words -> suffix. "401k" is a retirement
  //    account, not a price — excluded by number.
  out = out.replace(
    /\$?\b(\d+(?:\.\d+)?)[\s-]*(thousand|grand|k|million|mil)\b/gi,
    (match, num: string, suffix: string) => {
      const isMillion = /^(million|mil)$/i.test(suffix);
      if (!isMillion && num === "401") return match;
      return `$${num}${isMillion ? "M" : "K"}`;
    }
  );

  // 4. A bare 100–999 in a budget answer means thousands ("300 to 350"
  //    -> "$300K to $350K"). Never fires on part of a larger number
  //    ("350,000"), a decimal, or a number already carrying a suffix.
  //    ACCEPTED LIMITATION (review pass 7): space-separated thousands
  //    ("150 000") garble to "$150K 000" — guarding a 3-digit number
  //    followed by more digits would break the far more common spoken
  //    range "300 350" -> "$300K $350K", so the rare shape stays.
  out = out.replace(
    /(?<![\d.,])\$?\b([1-9]\d{2})\b(?![.,]\d)(?!\s*(?:k\b|thousand\b|grand\b|million\b|mil\b|hundred\b|%))/gi,
    "$$$1K"
  );

  // 5. A bare small decimal means millions ("1.2" -> "$1.2M").
  out = out.replace(
    /(?<![\d.,])\$?\b([1-9]\.\d)\b(?!\d)(?!\s*(?:k\b|thousand\b|grand\b|million\b|mil\b|%))/gi,
    "$$$1M"
  );

  // 6. A complete figure of 10,000 or more — "150,000", "$425,000",
  //    "350000", "1,200,000" — compacts to the same shape as the rules
  //    above ("$150K", "$425K", "$350K", "$1.2M"), so a budget reads
  //    identically whether the extractor handed us "150" or "150,000"
  //    (operator-approved 2026-08-30). Fail-open: a figure that would
  //    need more than one K-decimal / two M-decimals ("152,345") is
  //    left verbatim rather than rounded — never change the amount.
  out = out.replace(
    /(?<![\d.,])\$?\b(\d{1,3}(?:,\d{3})+|\d{5,})\b(?![.,]\d)(?!\s*(?:k\b|thousand\b|grand\b|million\b|mil\b|%))/gi,
    (match, digits: string) => {
      const value = Number(digits.replace(/,/g, ""));
      if (!Number.isFinite(value) || value < 10_000) return match;
      if (value >= 1_000_000) {
        if (value % 10_000 !== 0) return match;
        return `$${String(value / 1_000_000)}M`;
      }
      if (value % 100 !== 0) return match;
      return `$${String(value / 1_000)}K`;
    }
  );

  return out;
}

// ---------------------------------------------------------------------------
// Rule C — caller name: fix ALL-CAPS spelled-name reconstructions
// ---------------------------------------------------------------------------

// The agent's spelled-name read-back rule ("T-A-R-I-K — did I get that
// right?") makes the extraction model join the letters into "TARIK"
// (observed live 2026-08-29). Title-case ONLY a name with no lowercase
// letters anywhere — a mixed-case name ("McDonald", "DiCaprio") is
// already deliberate and is never touched. Within an all-caps name,
// 1–2 letter runs stay as-is (initials, "TJ", "JR" — no way to know
// their intended casing), so "O'BRIEN" -> "O'Brien" keeps its O.
export function normalizeCallerName(name: string | null): string | null {
  if (name === null) return null;
  if (/\p{Ll}/u.test(name)) return name;
  return name.replace(/\p{Lu}{3,}/gu, (word) => word[0] + word.slice(1).toLocaleLowerCase());
}

// ---------------------------------------------------------------------------
// Negation and past-context guards for the urgency keyword detectors
// (review pass 19, 2026-09-19, finding 1)
// ---------------------------------------------------------------------------

// The urgency/deadline/short-window detectors below and in
// postCallExtraction.ts are keyword heuristics. Until this pass they had
// no notion of negation, so "no rush, by the end of next year", "not
// urgent at all", "no deadline, whenever" and "not in the next 30 days"
// all minted HIGH urgency — on the one field the owner triages by.
//
// Two guards, both applied per MATCH (a token only counts when its own
// clause supports it):
//   - negation: a negating word within the 40 characters before the
//     token, in the same clause, cancels it ("not urgent", "no deadline",
//     "isn't time-sensitive", "not in the next 30 days"). The lookback
//     stops at a contrast word ("but", "however", "although") so "not an
//     emergency but urgent" still counts the second token.
//   - past context (day tokens only): "saw your sign today" is an
//     observation, not a deadline. A past/observation verb right before
//     the token cancels it.
// Plus one whole-text rule: the caller literally saying it is not urgent
// ("no rush", "not urgent", "nothing urgent", "no hurry", "no
// deadline/timeline", "whenever works") overrides every token — they
// answered the question themselves.
// Review pass 20 #2: the lookbacks used to span whole run-on sentences —
// any "won't"/"don't"/"not" up to 40 characters back cancelled a real
// deadline in an UNRELATED clause ("the seller won't sign and closing is
// tomorrow", "not sure who to call, I need help ASAP"), and "got" read the
// obligation "we've got to be out by Friday" as past context. Both
// lookbacks now stop at a clause break: sentence punctuation, a comma, or
// a joining/contrast word. "so" is deliberately NOT a break ("not so
// urgent" must stay negated).
const CLAUSE_BREAK = String.raw`(?:[.!?;,]|\b(?:and|but|however|although|though|except|because|while|whereas)\b)`;
// A bare "no" opening a reply ("no I need help today", "no the closing is
// tomorrow") is an interjection, not a negation of what follows.
const NEGATION_WORD = String.raw`(?:no\b(?!\s+(?:i|i'm|im|we|we're|you|it|it's|its|this|that|the|my|our|he|she|they)\b)|(?:not|nothing|never|isn'?t|aren'?t|wasn'?t|weren'?t|don'?t|doesn'?t|didn'?t|won'?t|without|hardly|rather than)\b)`;
const NEGATION_LOOKBACK = new RegExp(String.raw`\b${NEGATION_WORD}(?:(?!${CLAUSE_BREAK})[\s\S]){0,40}$`, "i");
const PAST_CONTEXT_LOOKBACK = new RegExp(
  String.raw`\b(?:saw|seen|noticed|drove (?:by|past)|passed|got(?!\s+to\b)|received|spoke|talked|heard|found|visited|looked at|toured|met|read|earlier|already)\b(?:(?!${CLAUSE_BREAK})[\s\S]){0,30}$`,
  "i"
);
const NON_URGENT_STATEMENT =
  /\b(?:no rush|no hurry|not (?:in (?:a|any) )?(?:rush|hurry)|not (?:really |that |so |very |particularly |at all )?urgent|nothing urgent|isn'?t urgent|no (?:real |particular |specific |hard )?(?:deadline|timeline|time ?frame|time pressure)|no time pressure|whenever (?:works|is convenient|you can|you get a chance)|(?:not|isn'?t) time[- ]sensitive)\b/i;
const CONTRAST_WORD = /\b(?:but|however|although|though|except|actually)\b/gi;

// The caller said in their own words that it is not urgent. Review pass
// 20 #2: when they then CORRECT themselves after a contrast word ("no
// rush on the search, but we need to be out by Friday"), the later clause
// decides — the statement only vetoes when it sits in the final
// contrast-separated part of what they said. Tokens are still scanned
// with the per-match negation guard either way.
export function statesNonUrgency(text: string): boolean {
  if (!NON_URGENT_STATEMENT.test(text)) return false;
  let lastContrastEnd = -1;
  for (const m of text.matchAll(CONTRAST_WORD)) lastContrastEnd = (m.index ?? 0) + m[0].length;
  if (lastContrastEnd === -1) return true;
  return NON_URGENT_STATEMENT.test(text.slice(lastContrastEnd));
}

// True when `regex` (which MUST carry the global flag) matches somewhere
// in `text` without a negation immediately before the match; with
// `guardPastContext`, an observation verb before the match cancels it too.
export function hasUnguardedMatch(regex: RegExp, text: string, guardPastContext = false): boolean {
  if (!regex.global) throw new Error("hasUnguardedMatch requires a global regex");
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0] === "") {
      regex.lastIndex += 1;
      continue;
    }
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    if (NEGATION_LOOKBACK.test(before)) continue;
    if (guardPastContext && PAST_CONTEXT_LOOKBACK.test(before)) continue;
    regex.lastIndex = 0;
    return true;
  }
  regex.lastIndex = 0;
  return false;
}

// ---------------------------------------------------------------------------
// Rule D — explicit short-window urgency detector
// ---------------------------------------------------------------------------

// True when the caller's own words state a concrete window of about a
// month or less WITH a number in it (operator-approved scope,
// 2026-08-29): "30 days", "thirty days", "in 3 weeks", "within a
// month", "this month". Vaguer or longer stays false ("60 days", "a
// couple months", "by spring") — those remain medium via qualification.
// "ago" phrases ("sold it 2 weeks ago") are about the past, not a
// window, and never count.
export function indicatesExplicitShortWindow(text: string | null): boolean {
  if (text === null) return false;
  // Working copy only — spelled numbers become digits for matching
  // ("thirty days" -> "30 days"); nothing here is ever stored.
  const t = text.replace(new RegExp(`\\b(?:${SMALL_NUMBER_PATTERN})\\b`, "gi"), (match) => {
    const value = parseSpelledCardinal(match);
    return value === null ? match : String(value);
  });
  // Each alternative is checked per match with the negation guard
  // (review pass 19, #1): "not in the next 30 days, more like 6 months"
  // used to read as a 30-day window.
  if (statesNonUrgency(t)) return false;
  return (
    hasUnguardedMatch(/\b(?:[1-9]|[12]\d|3[01])\s+days?\b(?!\s+ago\b)/gi, t) ||
    hasUnguardedMatch(/\b[1-4]\s+weeks?\b(?!\s+ago\b)/gi, t) ||
    hasUnguardedMatch(/\bthis\s+month\b/gi, t) ||
    hasUnguardedMatch(/\b(?:within|in|inside)\s+(?:the\s+next\s+)?(?:a|one|1)\s+month\b/gi, t) ||
    hasUnguardedMatch(/\ba\s+month\s+or\s+(?:less|sooner)\b/gi, t)
  );
}
