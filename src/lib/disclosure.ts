/**
 * Disclosure-phrase matching shared by config validation, the live-agent
 * consistency check, and (mirrored in SQL) the businesses greeting
 * constraint (audit #4, 2026-08-13 fifth pass).
 *
 * The original check was a bare case-insensitive substring: "This is not
 * an automated assistant" satisfied it while telling the caller the
 * opposite of the truth — and would additionally violate the hard
 * product rule that the AI must never claim to be human. This module
 * adds a NEGATION guard: a greeting where the phrase appears negated
 * ("not/never/no/n't [up to two filler words] <phrase>") is rejected
 * outright, in every layer, regardless of the disclosure boolean.
 *
 * Honest scope: this is a keyword guard, not language understanding.
 * Contrived phrasings ("before you reach our automated assistant...")
 * can still slip past a mechanical check — the authoritative control on
 * greeting MEANING remains human review, enforced by the readiness
 * fingerprint (any greeting change invalidates Bo's signoff and the
 * disclosure pieces of the legal fingerprint). This guard exists to
 * catch the outright-contradiction class mechanically, not to replace
 * that review.
 */

export function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function negatedPhrasePattern(phrase: string): RegExp {
  // not / never / no / -n't (isn't, ain't, aren't...), then at most
  // three filler words ("talking to an", "really an"...), then the
  // phrase. Must stay in sync with the SQL mirror in
  // supabase/migrations/20260813102000_disclosure_negation_check.sql.
  return new RegExp(`(?:\\bnot\\b|\\bnever\\b|\\bno\\b|n[’']t)(?:\\s+\\w+){0,3}\\s+${escapeForRegExp(phrase)}`, "i");
}

// True when the text contains the phrase in a negated form — always a
// configuration error: it either denies automation while disclosing is
// required, or claims humanity, which the product forbids outright.
export function containsNegatedDisclosurePhrase(text: string, phrase: string): boolean {
  if (phrase.trim() === "") return false;
  return negatedPhrasePattern(phrase).test(text);
}

// Case-insensitive substring presence (the original check, unchanged) —
// callers combine this with the negation guard above.
export function containsDisclosurePhrase(text: string, phrase: string): boolean {
  if (phrase.trim() === "") return false;
  return text.toLowerCase().includes(phrase.toLowerCase());
}
