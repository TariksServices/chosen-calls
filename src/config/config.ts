/**
 * Pilot configuration.
 *
 * Every default in this file is a PLACEHOLDER pending Bo's sign-off — see
 * PILOT_CONFIG.md for the full explanation of each value and what still
 * needs confirmation. Application code must import `config` from here
 * rather than hardcoding any of these values directly.
 *
 * Override any value via environment variables (see each field below).
 * No real secrets or real contact info belong in this file's fallbacks —
 * only obviously-fake placeholders (e.g. reserved 555 phone numbers and the
 * example.com domain).
 *
 * Structural validation (malformed values, contradictory settings) runs
 * unconditionally, in every environment. A separate staging/production
 * readiness gate (bottom of this file) additionally refuses to start in
 * `staging` or `production` APP_MODE while required values are still
 * placeholders, fake, missing, or unapproved — see `assertReadinessGate`.
 *
 * Error messages never include full phone numbers, email addresses, or
 * other contact values — see `redactLast2`. At most the final two
 * characters are shown, only where that's genuinely useful for debugging.
 */

import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { AGENT_PROMPT_FILES, extractSpokenPrompt as extractRegisteredSpokenPrompt } from "../lib/liveAgentConsistency";
import { resolve } from "node:path";
import {
  ALLOWED_CALLER_CATEGORIES,
  ALLOWED_URGENT_CATEGORIES,
  isValidE164PhoneNumber,
  isValidEmailAddress,
  redactLast2,
} from "./fixedAllowlists";
// Used only by the staging/production readiness gate at the bottom of
// this file. No import cycle: notificationProviders imports nothing but
// ./fixedAllowlists.
import { resolveConfiguredProviders } from "../lib/notificationProviders";
import { containsNegatedDisclosurePhrase } from "../lib/disclosure";

// The deployed voice agent cannot read config.ts or environment variables
// during a call. Its version-controlled prompt is therefore itself a
// safety-critical approval input. Hashing it binds readiness signoff to
// the exact embedded FAQ wording and all other spoken rules.
//
// Resolved relative to __dirname (this file's own location at runtime),
// NOT process.cwd() — cwd depends entirely on the directory a process
// happens to be launched from, which is not a reliable way to find a file
// that lives at a fixed position in this repo. `tsx src/config/config.ts`
// (dev; __dirname = <repo>/src/config) and the compiled
// dist/config/config.js (prod; __dirname = <repo>/dist/config) are both
// exactly two directories below the repo root, so the same
// "../../agent/..." resolves correctly in either case — AS LONG AS a
// deployment ships the agent/ directory alongside dist/, not dist/ alone.
// That's a real deployment requirement, not automatic — see this file's
// own checklist item about agent/ being committed to version control, and
// PILOT_CONFIG.md's Known limitations.
const CHECKMATE_AGENT_PROMPT_PATH = resolve(
  __dirname,
  "../../agent/checkmate-group/system-prompt.md"
);

function readCheckmateAgentPrompt(): string {
  try {
    return readFileSync(CHECKMATE_AGENT_PROMPT_PATH, "utf8");
  } catch (err) {
    throw new Error(
      `Invalid deployment: could not read the Checkmate Group agent prompt at "${CHECKMATE_AGENT_PROMPT_PATH}". ` +
        "This file is safety-critical — it's hashed into the readiness fingerprint below and is the source of truth for FAQ approval — and must ship as part of every deployment, alongside dist/, not just the compiled TypeScript output. " +
        `Original error: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
}

const checkmateAgentPromptRaw = readCheckmateAgentPrompt();

// Only Sections 1–8 (the part actually copied into ElevenLabs' system
// prompt field) are hashed for readiness purposes — bracketed by these
// exact HTML-comment markers in the prompt file itself. Editing Section 9
// (dashboard config reference) or Section 10 (pre-launch checklist) must
// not spuriously invalidate a prior sign-off, since neither one reaches
// the live agent's actual behavior.
const SPOKEN_PROMPT_START_MARKER = "<!-- spoken-prompt:start -->";
const SPOKEN_PROMPT_END_MARKER = "<!-- spoken-prompt:end -->";

// Non-overlapping occurrence count — used throughout this file's prompt
// parsing to reject duplicate/stray markers instead of silently taking
// the first match, which would let unreviewed content (a second boundary
// pasted in during an edit, an example marker left in reference prose)
// slip past parsing undetected.
function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

function extractSpokenPrompt(fullPromptText: string): string {
  const startCount = countOccurrences(fullPromptText, SPOKEN_PROMPT_START_MARKER);
  const endCount = countOccurrences(fullPromptText, SPOKEN_PROMPT_END_MARKER);
  if (startCount !== 1 || endCount !== 1) {
    throw new Error(
      `Invalid Checkmate Group agent prompt: expected exactly one "${SPOKEN_PROMPT_START_MARKER}" and one "${SPOKEN_PROMPT_END_MARKER}" marker, found ${startCount} and ${endCount} respectively. The readiness fingerprint cannot be computed unambiguously.`
    );
  }
  const startIdx = fullPromptText.indexOf(SPOKEN_PROMPT_START_MARKER);
  const endIdx = fullPromptText.indexOf(SPOKEN_PROMPT_END_MARKER);
  if (endIdx < startIdx) {
    throw new Error(
      `Invalid Checkmate Group agent prompt: "${SPOKEN_PROMPT_END_MARKER}" appears before "${SPOKEN_PROMPT_START_MARKER}".`
    );
  }
  return fullPromptText.slice(startIdx + SPOKEN_PROMPT_START_MARKER.length, endIdx).trim();
}

const checkmateAgentSpokenPrompt = extractSpokenPrompt(checkmateAgentPromptRaw);
const checkmateAgentPromptFingerprint = createHash("sha256")
  .update(checkmateAgentSpokenPrompt, "utf8")
  .digest("hex");

// EVERY live agent's spoken prompt is in the readiness fingerprint, not
// just the demo's (review pass 18, #2). Until 2026-09-16 only the demo
// file above was hashed: Sabrina's prompt — the one real client's spoken
// rules — could be edited, pushed live and armed with no sign-off step
// ever firing, while the fingerprint script and README both claimed the
// prompt files were covered. The set of files comes from the SAME
// registry the runtime live-agent check and verify:agent use
// (src/lib/liveAgentConsistency.ts, AGENT_PROMPT_FILES), so adding a
// client there adds it here with no second list to forget. An
// unreadable or marker-broken file throws at startup, like the demo
// file: an unhashable prompt is an invalid deployment, never a skip.
function fingerprintRegisteredAgentPrompt(agentId: string, promptPath: string): string {
  let raw: string;
  try {
    raw = readFileSync(promptPath, "utf8");
  } catch (err) {
    throw new Error(
      `Invalid deployment: could not read the registered prompt file for agent ${agentId} at "${promptPath}" — it is hashed into the readiness fingerprint and must ship with every deployment. Original error: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  return createHash("sha256").update(extractRegisteredSpokenPrompt(raw), "utf8").digest("hex");
}
const registeredAgentPromptFingerprints = Object.keys(AGENT_PROMPT_FILES)
  .sort()
  .map((agentId) => `${agentId}=${fingerprintRegisteredAgentPrompt(agentId, AGENT_PROMPT_FILES[agentId])}`)
  .join(",");

function getEnvString(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

// Rejects blank/whitespace-only values instead of silently accepting them —
// an empty or all-whitespace business name or greeting would otherwise pass
// through untouched and only surface as a broken/silent call experience at
// runtime, not a startup failure. Trims the stored value too, same as the
// phone/email validators below, so accidental leading/trailing whitespace
// doesn't linger in spoken text.
function getValidatedNonEmptyString(name: string, fallback: string): string {
  const value = getEnvString(name, fallback);
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error(`Invalid value for ${name}: must not be blank or whitespace-only.`);
  }
  return trimmed;
}

// Only exact "true" / "false" (case-insensitive, trimmed) are accepted.
// Anything else fails startup rather than silently coercing to a boolean.
function getEnvBool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error(
    `Invalid value for ${name}: "${value}". Allowed values are "true" or "false".`
  );
}

// redactLast2 (the last-2-characters redaction policy for contact values
// in diagnostics) moved to ./fixedAllowlists so notificationProviders.ts
// shares the identical definition — see its comment there.

// ---------------------------------------------------------------------------
// Operating mode
// ---------------------------------------------------------------------------
//
// This is the ONE mechanism that decides whether the readiness gate runs.
// There is deliberately no NODE_ENV or PRODUCTION_MODE fallback logic
// anywhere in this file — APP_MODE must be set explicitly, and an
// unset/unknown value fails startup rather than quietly defaulting to a
// "safe" mode. "staging" and "production" both run the full gate.

const APP_MODES = ["development", "test", "staging", "production"] as const;
type AppMode = (typeof APP_MODES)[number];

function getAppMode(): AppMode {
  const raw = process.env.APP_MODE;
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      `APP_MODE is required and was not set. Must be exactly one of: ${APP_MODES.join(", ")}.`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!(APP_MODES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid APP_MODE: "${raw}". Must be exactly one of: ${APP_MODES.join(", ")}.`
    );
  }
  return normalized as AppMode;
}

const appMode = getAppMode();
const isReadinessGateRequired = appMode === "staging" || appMode === "production";
// Exported for the env-vs-database consistency check (src/lib/
// configDbConsistency.ts callers) — enforcement severity follows the
// same staging/production line as the readiness gate itself.
export const readinessGateRequired = isReadinessGateRequired;

// ---------------------------------------------------------------------------
// Answer mode
// ---------------------------------------------------------------------------
//
// Replaces a plain ANSWER_CALLS_24X7 boolean: a boolean can only ever mean
// "on" or "off", but call-answering behavior has more than two meaningful
// states, and a boolean invites an implicit, undocumented default. There is
// no undefined/implicit state here — ANSWER_MODE is required (no fallback).
//
// Only values with real call-handling logic behind them are accepted:
//
// - "always": answer every incoming call, 24/7, regardless of hours. This
//   is the current pilot default (see PILOT_CONFIG.md), and currently the
//   ONLY accepted value.
//
// "business_hours_only" and "missed_calls_only" are recognized NAMES for a
// future phase (see RESERVED_FUTURE_ANSWER_MODES below) — answer only during
// callHandling.operatingHours, and never answer live at all (only engaging
// calls already missed), respectively — but neither has any call-handling
// logic implemented anywhere in this codebase yet. Selecting either one
// fails startup with a specific "reserved for a future phase" error rather
// than being silently accepted or indistinguishable from a plain typo. Once
// the corresponding logic is built, move the value from
// RESERVED_FUTURE_ANSWER_MODES into ANSWER_MODES.
const ANSWER_MODES = ["always"] as const;
type AnswerMode = (typeof ANSWER_MODES)[number];

// Recognized but not yet implemented — see comment above. Kept as a
// separate list (rather than just letting them fall into "invalid value")
// so the error message can tell an operator "this is planned but not built
// yet" apart from "this isn't a real value at all".
const RESERVED_FUTURE_ANSWER_MODES = ["business_hours_only", "missed_calls_only"] as const;

function getValidatedAnswerMode(name: string): AnswerMode {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      `${name} is required and was not set. Must be exactly one of: ${ANSWER_MODES.join(", ")}.`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if ((RESERVED_FUTURE_ANSWER_MODES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid value for ${name}: "${raw}" is reserved for a future phase and has no call-handling logic implemented yet. Currently accepted: ${ANSWER_MODES.join(", ")}.`
    );
  }
  if (!(ANSWER_MODES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid value for ${name}: "${raw}". Must be exactly one of: ${ANSWER_MODES.join(", ")}.`
    );
  }
  return normalized as AnswerMode;
}

const answerMode = getValidatedAnswerMode("ANSWER_MODE");

function isValidIanaTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

function getEnvTimeZone(name: string, fallback: string): string {
  const value = getEnvString(name, fallback);
  if (!isValidIanaTimeZone(value)) {
    throw new Error(`Invalid IANA time zone for ${name}: "${value}".`);
  }
  return value;
}

// Retention days must be a finite positive whole number within a sane range
// (1 day .. 10 years). Invalid values fail startup instead of falling back silently.
function getValidatedRetentionDays(
  name: string,
  fallback: number,
  { min, max }: { min: number; max: number }
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < min ||
    parsed > max
  ) {
    throw new Error(
      `Invalid value for ${name}: "${raw}". Must be a whole number between ${min} and ${max}.`
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Days / hours validation
// ---------------------------------------------------------------------------

const ALLOWED_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
type Day = (typeof ALLOWED_DAYS)[number];

// Rejects empty lists, blank entries, values outside the fixed weekday set,
// and duplicates. No silent filtering — a malformed entry fails startup.
function getValidatedDays(name: string, fallback: readonly Day[]): Day[] {
  const value = process.env[name];
  const items =
    value === undefined || value === ""
      ? [...fallback]
      : value.split(",").map((item) => item.trim());

  if (items.length === 0) {
    throw new Error(`Invalid value for ${name}: day list must not be empty.`);
  }

  const seen = new Set<string>();
  for (const day of items) {
    if (day === "") {
      throw new Error(`Invalid value for ${name}: blank day entries are not allowed.`);
    }
    if (!(ALLOWED_DAYS as readonly string[]).includes(day)) {
      throw new Error(
        `Invalid day "${day}" for ${name}. Allowed values: ${ALLOWED_DAYS.join(", ")}.`
      );
    }
    if (seen.has(day)) {
      throw new Error(`Invalid value for ${name}: duplicate day "${day}".`);
    }
    seen.add(day);
  }

  return items as Day[];
}

const TIME_24H_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

// Strict 24-hour HH:MM only — "9:00", "24:00", "9am", etc. all fail startup.
function getValidatedTime(name: string, fallback: string): string {
  const value = getEnvString(name, fallback);
  if (!TIME_24H_PATTERN.test(value)) {
    throw new Error(
      `Invalid time for ${name}: "${value}". Must be 24-hour HH:MM (e.g. "09:00").`
    );
  }
  return value;
}

// The exact, documented interpretation of a day + overnight interval: a
// listed day owns the interval beginning on that day and ending the
// following morning. E.g. Mon 22:00-06:00 (overnight) means Monday 22:00
// through Tuesday 06:00 — every consumer of `days`/`start`/`end`/`overnight`
// must use this same interpretation, not invent its own.
const OVERNIGHT_DAY_OWNERSHIP_RULE =
  "Each listed day owns the interval starting on that day and ending the following calendar day's morning (e.g. Mon 22:00-06:00 means Monday 22:00 through Tuesday 06:00).";

// An hours interval must have a genuine direction that matches `overnight`
// exactly — nothing is silently corrected:
//   overnight=false requires start < end (a same-day interval)
//   overnight=true  requires start > end (an overnight interval)
// Equal start/end is always invalid, regardless of `overnight`.
function getValidatedHoursInterval(
  startName: string,
  startFallback: string,
  endName: string,
  endFallback: string,
  overnightName: string
): { start: string; end: string; overnight: boolean; dayOwnershipRule: string | null } {
  const start = getValidatedTime(startName, startFallback);
  const end = getValidatedTime(endName, endFallback);
  const overnight = getEnvBool(overnightName, false);

  if (start === end) {
    throw new Error(
      `Invalid hours interval: ${startName} and ${endName} must not be equal ("${start}").`
    );
  }

  // "HH:MM" is fixed-width and zero-padded, so lexicographic comparison of
  // the validated strings is equivalent to numeric time-of-day comparison.
  const startBeforeEnd = start < end;

  if (!overnight && !startBeforeEnd) {
    throw new Error(
      `Invalid hours interval: ${overnightName} is "false" but ${startName} ("${start}") is after ${endName} ("${end}"). A same-day interval requires ${startName} before ${endName} — fix the times, or set ${overnightName}="true" for an overnight interval.`
    );
  }
  if (overnight && startBeforeEnd) {
    throw new Error(
      `Invalid hours interval: ${overnightName} is "true" but ${startName} ("${start}") is before ${endName} ("${end}"). An overnight interval requires ${startName} to be AFTER ${endName} (e.g. 22:00-06:00) — fix the times, or set ${overnightName}="false".`
    );
  }

  return { start, end, overnight, dayOwnershipRule: overnight ? OVERNIGHT_DAY_OWNERSHIP_RULE : null };
}

// A general "pick a subset of a fixed allowlist" validator, used for lists
// that are allowed to be a subset. Rejects blanks, unknown values, and duplicates without
// ever silently dropping a bad entry. `allowEmpty` permits a genuinely
// optional list (e.g. optional qualification questions).
//
// Unset (env var not present at all) falls back to `fallback`. An env var
// that IS present but blank/whitespace-only is treated as an explicit,
// deliberate empty list — not as "unset" — so it's distinguishable from
// not configuring the variable at all: `allowEmpty` lists accept it as
// `[]`, and lists that require at least one entry correctly reject it with
// the "must not be empty" error below, rather than silently falling back
// to defaults and masking the fact that something was explicitly cleared.
function getValidatedAllowedList(
  name: string,
  fallback: readonly string[],
  allowed: readonly string[],
  options: { allowEmpty?: boolean } = {}
): string[] {
  const value = process.env[name];
  let items: string[];
  if (value === undefined) {
    items = [...fallback];
  } else if (value.trim() === "") {
    items = [];
  } else {
    items = value.split(",").map((item) => item.trim());
  }

  if (!options.allowEmpty && items.length === 0) {
    throw new Error(`Invalid value for ${name}: list must not be empty.`);
  }

  const seen = new Set<string>();
  for (const item of items) {
    if (item === "") {
      throw new Error(`Invalid value for ${name}: blank entries are not allowed.`);
    }
    if (!allowed.includes(item)) {
      throw new Error(`Invalid value "${item}" for ${name}. Allowed values: ${allowed.join(", ")}.`);
    }
    if (seen.has(item)) {
      throw new Error(`Invalid value for ${name}: duplicate entry "${item}".`);
    }
    seen.add(item);
  }

  return items;
}

// Every field in `mandatory` must be present in `list` — used so an env
// override can narrow *which optional extras* are asked, but can never drop
// a field the documented qualification rule structurally depends on.
function assertContainsAll(name: string, list: readonly string[], mandatory: readonly string[]): void {
  const missing = mandatory.filter((item) => !list.includes(item));
  if (missing.length > 0) {
    throw new Error(
      `Invalid value for ${name}: missing field(s) required by the qualification rule: ${missing.join(", ")}. Environment configuration cannot weaken this documented rule.`
    );
  }
}

// At least one of `options` must be present in `list`.
function assertContainsAtLeastOne(name: string, list: readonly string[], options: readonly string[]): void {
  if (!options.some((option) => list.includes(option))) {
    throw new Error(
      `Invalid value for ${name}: must include at least one of ${options.join(", ")}, as required by the qualification rule.`
    );
  }
}

function assertDisjoint(
  firstName: string,
  first: readonly string[],
  secondName: string,
  second: readonly string[]
): void {
  const overlap = first.filter((item) => second.includes(item));
  if (overlap.length > 0) {
    throw new Error(
      `Invalid configuration: ${firstName} and ${secondName} overlap: ${overlap.join(", ")}. A question cannot be both required and optional.`
    );
  }
}

// ---------------------------------------------------------------------------
// FAQ topics and answers
// ---------------------------------------------------------------------------

// Fixed allowlist matching PILOT_CONFIG.md's approved FAQ topic list exactly
// (Section 12). Not expanded via environment variables — Bo must approve any
// addition, which means changing this constant, not setting an env var. None
// of these topics touch legal, tax, financial, lending, or other advice the
// AI must never give — that boundary is preserved by keeping this list fixed.
const APPROVED_FAQ_TOPICS = [
  "general_steps_buying_a_home",
  "meaning_of_mortgage_preapproval",
  "general_purpose_of_inspection",
  "general_purpose_of_appraisal",
  "basic_explanation_of_earnest_money",
  "how_to_contact_checkmate_group",
  "service_areas",
  "business_hours",
  "how_to_request_a_consultation",
] as const;

type FaqTopic = (typeof APPROVED_FAQ_TOPICS)[number];

function isApprovedFaqTopic(value: string): value is FaqTopic {
  return (APPROVED_FAQ_TOPICS as readonly string[]).includes(value);
}

// The mandatory FAQ refusal. Fixed constant — deliberately NOT read from an
// environment variable, so it can't be blanked out or silently rewritten by
// deployment config. This exact wording is what every unapproved or unknown
// question must route to.
//
// Deliberately does not offer to take contact information or promise a
// follow-up, even conditionally: this line fires regardless of caller type
// (including wrong_number/spam, where the agent prompt's Section 4.5/4.6
// and 5.3 forbid collecting information or promising a callback at all)
// and regardless of whether the caller already declined to share contact
// information (Section 4.7, which forbids asking again). A prior version
// conditioned the promise on "if you can share a callback number," but
// that still actively solicited a callback number unconditionally by
// caller type — merely conditioning the PROMISE didn't address the
// SOLICITATION, which is exactly what those sections forbid regardless of
// whether a promise follows it. The agent prompt's Section 4 question
// paths already collect contact info where that's appropriate, and
// Section 5 already promises a callback only once a usable number is
// actually obtained — this fallback doesn't need to duplicate either job,
// and every prior attempt to have it do so recreated the same conflict.
// Kept in sync by hand with agent/checkmate-group/system-prompt.md's
// Section 6 blockquote, which must read identically — no automated check
// enforces that agreement (unlike the per-topic FAQ answers, which do have
// one); this is a known, currently-manual sync point.
const UNAPPROVED_FAQ_RESPONSE = "I don't want to give you inaccurate information about that.";

// An FAQ answer is either explicitly approved with non-blank text, or it is
// unavailable (`approved: false`, `text: null`). There is no third state
// where placeholder text is stored as if it were a real answer — a topic is
// either genuinely approved, or it has nothing, forcing callers to fall back.
interface FaqAnswerState {
  approved: boolean;
  text: string | null;
}

// Per topic: FAQ_ANSWER_APPROVED_<TOPIC> (bool, strict true/false) must be
// explicitly "true" for env-provided text to count as approved — setting
// FAQ_ANSWER_<TOPIC> alone does NOT auto-approve it. Claiming approval with
// blank/whitespace-only text fails startup.
function buildApprovedFaqAnswers(): Record<FaqTopic, FaqAnswerState> {
  const answers = {} as Record<FaqTopic, FaqAnswerState>;
  for (const topic of APPROVED_FAQ_TOPICS) {
    const envKey = topic.toUpperCase();
    const approved = getEnvBool(`FAQ_ANSWER_APPROVED_${envKey}`, false);
    const rawText = getEnvString(`FAQ_ANSWER_${envKey}`, "");

    if (approved && rawText.trim() === "") {
      throw new Error(
        `Invalid FAQ configuration for topic "${topic}": FAQ_ANSWER_APPROVED_${envKey} is "true" but FAQ_ANSWER_${envKey} is blank. An approved answer must have non-blank text.`
      );
    }

    answers[topic] = approved
      ? { approved: true, text: rawText.trim() }
      : { approved: false, text: null };
  }
  return answers;
}

// A deterministic fingerprint of the exact, normalized topic+answer set —
// NOT a manually-bumped version string. Any wording change (or a topic
// flipping approved/unapproved) changes this digest. Iterates
// APPROVED_FAQ_TOPICS in its fixed declared order so the result is stable
// across runs regardless of environment variable ordering. FAQ content is
// not secret (it's meant to be spoken to callers), so the full normalized
// text is safe to include as hash input.
function computeFaqFingerprint(answers: Record<FaqTopic, FaqAnswerState>): string {
  const canonical = JSON.stringify(APPROVED_FAQ_TOPICS.map((topic) => {
    const entry = answers[topic];
    const value = entry.approved && entry.text ? entry.text.trim() : "UNAPPROVED";
    return [topic, value];
  }));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

const ALLOWED_NOTIFICATION_CHANNELS = ["sms", "email"] as const;
type NotificationChannel = (typeof ALLOWED_NOTIFICATION_CHANNELS)[number];

// Only "sms" and/or "email" — rejects unsupported, duplicate, or empty channels.
function getValidatedNotificationChannels(
  name: string,
  fallback: readonly NotificationChannel[]
): NotificationChannel[] {
  const value = process.env[name];
  const items =
    value === undefined || value === ""
      ? [...fallback]
      : value.split(",").map((item) => item.trim().toLowerCase());

  if (items.length === 0) {
    throw new Error(`Invalid value for ${name}: at least one notification channel is required.`);
  }

  const seen = new Set<string>();
  for (const item of items) {
    if (item === "") {
      throw new Error(`Invalid value for ${name}: blank channel entries are not allowed.`);
    }
    if (!(ALLOWED_NOTIFICATION_CHANNELS as readonly string[]).includes(item)) {
      throw new Error(
        `Invalid channel "${item}" for ${name}. Allowed values: ${ALLOWED_NOTIFICATION_CHANNELS.join(", ")}.`
      );
    }
    if (seen.has(item)) {
      throw new Error(`Invalid value for ${name}: duplicate channel "${item}".`);
    }
    seen.add(item);
  }

  return items as NotificationChannel[];
}

// Fixed vocabulary of caller categories/urgency labels/callback reasons —
// defined in fixedAllowlists.ts (not here) specifically so code that only
// needs these fixed constants (e.g. src/lib/postCallExtraction.ts's pure,
// unit-tested functions) doesn't have to import this entire file and
// trigger its eager env-var validation (APP_MODE/ANSWER_MODE etc., required
// with no fallback) just to read a fixed array. Re-exported here so
// existing call sites within this file keep working unchanged.
// ALLOWED_CALLER_CATEGORIES: the allowlist for which categories can trigger
// a notification, and (via src/lib/postCallExtraction.ts) the allowlist the
// post-call webhook handler validates ElevenLabs' extracted
// `caller_category` Data Collection value against — untrusted LLM output
// must never be written to calls.caller_category without passing this
// check first (ARCHITECTURE.md §5a).
// ALLOWED_CALLBACK_REASONS mirrors leads.callback_reason's DB CHECK
// constraint and src/lib/supabase.ts's CallbackReason type exactly. Removed
// from config.ts during the live-transfer cleanup (ARCHITECTURE.md's
// "Consequences for config.ts") as "not yet enforced anywhere in code
// ahead of having anything to enforce it against" — the post-call webhook
// handler is that something now: ElevenLabs' extracted `callback_reason`
// Data Collection value (agent/checkmate-group/system-prompt.md §9.1) is
// untrusted LLM output and must be validated against this exact allowlist
// before being written to leads.callback_reason, the same way
// caller_category is validated above.
export {
  ALLOWED_CALLER_CATEGORIES,
  ALLOWED_URGENT_CATEGORIES,
  ALLOWED_CALLBACK_REASONS,
} from "./fixedAllowlists";

// ---------------------------------------------------------------------------
// Buyer / seller qualification
// ---------------------------------------------------------------------------

const ALLOWED_BUYER_QUESTIONS = [
  "name",
  "phone_number",
  "already_working_with_agent",
  "preapproval_status",
  // Split from a single "area_or_price_range" question into two — matches
  // Section 4.1 of the spoken prompt, which asks these as two separate
  // questions (each a single required attempt, not forced together), and
  // §9.1's Data Collection fields (buyer_area/buyer_budget), which mirror
  // the same split.
  "area",
  "budget",
  "reason_for_calling",
  "timeline",
  "financing_type",
  "specific_property_interest",
] as const;

const ALLOWED_SELLER_QUESTIONS = [
  "name",
  "phone_number",
  "property_address",
  "reason_for_selling_or_timeline",
  "already_listed_with_agent",
] as const;

// Typed representation of PILOT_CONFIG.md's documented "qualified lead"
// definitions. Deliberately NOT "all required questions answered" — that
// would be a different (more permissive) rule than the one Bo described.
// The structural fields (disqualifying condition, which detail(s) must be
// present) are fixed, matching the current documented wording; `approved`
// is a separate, explicit env-driven flag so the readiness gate can block
// on this specific business rule until Bo confirms it — independent of the
// general BO_READINESS_SIGNOFF catch-all.
const BUYER_QUALIFICATION_RULE = {
  approved: getEnvBool("BUYER_QUALIFICATION_RULE_APPROVED", false),
  disqualifyIfAlreadyWorkingWithAgent: true,
  requiredForQualification: ["name", "phone_number"] as const,
  requiresAtLeastOneOf: ["preapproval_status", "timeline"] as const,
};

const SELLER_QUALIFICATION_RULE = {
  approved: getEnvBool("SELLER_QUALIFICATION_RULE_APPROVED", false),
  disqualifyIfAlreadyListedWithAgent: true,
  requiredForQualification: ["name", "phone_number", "property_address"] as const,
};

// Fields the qualification rule structurally depends on: the data needed to
// evaluate the disqualifying condition, plus (for buyers) at least one
// qualifying detail. An env override may add extra questions, but can never
// omit these — omitting one would silently weaken the documented rule.
// This set matches PILOT_CONFIG.md's documented required-questions list
// exactly (name, phone number, representation status, area, budget,
// reason for calling) — the "at least one of" detail is checked separately.
const BUYER_MANDATORY_REQUIRED_QUESTIONS = [
  "name",
  "phone_number",
  "already_working_with_agent",
  "area",
  "budget",
  "reason_for_calling",
] as const;
const BUYER_MANDATORY_AT_LEAST_ONE_OF = ["preapproval_status", "timeline"] as const;
// Matches PILOT_CONFIG.md's documented seller required-questions list
// exactly (name, phone number, property address, reason for selling/
// timeline, representation status).
const SELLER_MANDATORY_REQUIRED_QUESTIONS = [
  "name",
  "phone_number",
  "property_address",
  "reason_for_selling_or_timeline",
  "already_listed_with_agent",
] as const;

// ---------------------------------------------------------------------------
// Obviously-fake placeholder values (never real secrets/contact info)
// ---------------------------------------------------------------------------

// Reserved-for-fiction phone number (555 numbers are never issued in the
// North American Numbering Plan) — safe to keep in source, never a real one.
const PLACEHOLDER_RECIPIENT_PHONE = "+15555550100";
// example.com is reserved for documentation/placeholder use (RFC 2606).
const PLACEHOLDER_RECIPIENT_EMAIL = "bo@example.com";

// ---------------------------------------------------------------------------
// Phone / email destination validation
// ---------------------------------------------------------------------------

// E164_PATTERN/EMAIL_PATTERN and their isValid*/re-exported here from
// fixedAllowlists.ts — same reasoning as ALLOWED_CALLER_CATEGORIES above:
// these are fixed format rules, not env-derived, so code that only needs
// them (src/lib/postCallExtraction.ts) imports fixedAllowlists.ts directly
// rather than pulling in this whole file's eager env validation. One
// definition of "valid," not two independently-maintained regexes that
// could silently drift apart between this file's env-var validation and
// runtime validation of untrusted external input (e.g. an ElevenLabs Data
// Collection value).
export { isValidE164PhoneNumber, isValidEmailAddress } from "./fixedAllowlists";

// Required destination — always resolves to a real or fake value, never
// blank. Error messages never include the full value — only the env var
// name, the failure reason, and (where useful) the last 2 characters.
function getValidatedPhoneNumber(name: string, fallback: string): string {
  const value = getEnvString(name, fallback);
  const trimmed = value.trim();
  if (trimmed !== value) {
    throw new Error(`Invalid value for ${name}: leading/trailing whitespace is not allowed (value ends in "${redactLast2(value)}").`);
  }
  if (!isValidE164PhoneNumber(trimmed)) {
    throw new Error(
      `Invalid phone number for ${name}: must be E.164 format, e.g. "+15555550100" (value ends in "${redactLast2(trimmed)}").`
    );
  }
  return trimmed;
}

function getValidatedEmail(name: string, fallback: string): string {
  const value = getEnvString(name, fallback);
  const trimmed = value.trim();
  if (trimmed !== value) {
    throw new Error(`Invalid value for ${name}: leading/trailing whitespace is not allowed (value ends in "${redactLast2(value)}").`);
  }
  if (!isValidEmailAddress(trimmed)) {
    throw new Error(`Invalid email address for ${name}: must look like a valid email address (value ends in "${redactLast2(trimmed)}").`);
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Cross-validated values (computed before assembly so contradictions between
// fields can be checked, not just each field in isolation)
// ---------------------------------------------------------------------------

// Recording invariant: only "both off" or "both on" are valid — any mixed
// state (recording without storage, or storage without recording) is a
// contradiction. Both default off.
const callsRecorded = getEnvBool("CALLS_RECORDED", false);
const storeRecordings = getEnvBool("STORE_RECORDINGS", false);
if (callsRecorded !== storeRecordings) {
  throw new Error(
    `Invalid recording configuration: CALLS_RECORDED (${callsRecorded}) and STORE_RECORDINGS (${storeRecordings}) must match — only "both false" or "both true" are valid.`
  );
}
// Audit #1 (2026-08-13): recording cannot be enabled AT ALL yet — the
// webhook route acknowledges post_call_audio without persisting anything
// (deliberate scope reduction; see src/routes/webhooks.ts), so a
// deployment with recording "on" would mean ElevenLabs retains audio
// while this system holds no recording, no deletion reference, no
// retention enforcement, and no audit trail for it. Legal review passing
// over that state would certify something the system cannot honor.
// Fail closed here until a real audio persistence path exists; remove
// this check ONLY as part of building that path.
if (callsRecorded) {
  throw new Error(
    "Invalid recording configuration: CALLS_RECORDED/STORE_RECORDINGS cannot be enabled — no audio persistence path exists (post_call_audio webhooks are acknowledged but never stored), so recordings would be retained by ElevenLabs with no local reference, retention enforcement, or audit trail. Build the audio pipeline before enabling recording."
  );
}

const notificationChannels = getValidatedNotificationChannels("NOTIFICATION_CHANNELS", [
  "sms",
  "email",
]);
const notificationRecipientPhone = getValidatedPhoneNumber(
  "NOTIFICATION_RECIPIENT_PHONE",
  PLACEHOLDER_RECIPIENT_PHONE
);
const notificationRecipientEmail = getValidatedEmail(
  "NOTIFICATION_RECIPIENT_EMAIL",
  PLACEHOLDER_RECIPIENT_EMAIL
);

const faqApprovedAnswers = buildApprovedFaqAnswers();
const faqFingerprint = computeFaqFingerprint(faqApprovedAnswers);

// The agent prompt file (agent/checkmate-group/system-prompt.md) is the
// only thing that actually reaches the live ElevenLabs agent — this
// backend's own FAQ_ANSWER_<TOPIC>/FAQ_ANSWER_APPROVED_<TOPIC> env vars
// cannot (no mid-call tool-call channel exists; see that file's Section 6
// note). The two are otherwise independent copies of the same
// information with nothing stopping them from silently disagreeing.
// Parsing the prompt file's own approved-answers block and comparing it
// against this backend's copy, failing closed on any mismatch, is what
// actually closes that gap — a startup crash instead of a silent,
// undetectable drift.
//
// The placeholder text below must match agent/checkmate-group/
// system-prompt.md's own topic-block placeholder exactly.
const FAQ_TOPIC_PLACEHOLDER_TEXT = "*(none yet — use the fallback line)*";
const FAQ_TOPIC_START_PREFIX = "<!-- faq-topic:";
const FAQ_TOPIC_END_MARKER = "<!-- /faq-topic -->";

// Parses ONLY the spoken portion of the prompt (between spoken-prompt:start
// and spoken-prompt:end), not the whole file. Section 9/10 are reference
// material that never reaches the live agent — if either ever contained
// something that looked like a FAQ marker (an example, a stray paste),
// scanning the full file would silently fold it into approval state.
// Also rejects duplicate or stray markers outright rather than taking the
// first match: a copy-paste accident that leaves two blocks for the same
// topic (or an extra, unrecognized topic key) means this file no longer
// unambiguously says what the agent is approved to speak, which is exactly
// the condition this parser exists to catch, not paper over.
function parseAgentPromptFaqAnswers(
  spokenPromptText: string
): Record<FaqTopic, FaqAnswerState> {
  const startMarkerCount = countOccurrences(spokenPromptText, FAQ_TOPIC_START_PREFIX);
  const endMarkerCount = countOccurrences(spokenPromptText, FAQ_TOPIC_END_MARKER);
  if (startMarkerCount !== APPROVED_FAQ_TOPICS.length || endMarkerCount !== APPROVED_FAQ_TOPICS.length) {
    throw new Error(
      `Invalid Checkmate Group agent prompt: expected exactly ${APPROVED_FAQ_TOPICS.length} FAQ block(s) (one per APPROVED_FAQ_TOPICS entry) in the spoken prompt, but found ${startMarkerCount} start marker(s) and ${endMarkerCount} end marker(s). A duplicate or stray FAQ marker would let unreviewed wording reach the parser undetected.`
    );
  }

  const result = {} as Record<FaqTopic, FaqAnswerState>;
  for (const topic of APPROVED_FAQ_TOPICS) {
    const startMarker = `<!-- faq-topic: ${topic} -->`;
    const startOccurrences = countOccurrences(spokenPromptText, startMarker);
    if (startOccurrences !== 1) {
      throw new Error(
        `Invalid Checkmate Group agent prompt: expected exactly one FAQ block for topic "${topic}" (marker "${startMarker}"), found ${startOccurrences}. The prompt file and config.ts's APPROVED_FAQ_TOPICS have drifted out of sync.`
      );
    }
    const startIdx = spokenPromptText.indexOf(startMarker);
    const endIdx = spokenPromptText.indexOf(FAQ_TOPIC_END_MARKER, startIdx);
    if (endIdx === -1) {
      throw new Error(
        `Invalid Checkmate Group agent prompt: found the start of topic "${topic}"'s FAQ block but no matching "${FAQ_TOPIC_END_MARKER}" after it.`
      );
    }
    const block = spokenPromptText.slice(startIdx, endIdx);

    const statusMatches = [...block.matchAll(/Status:\s*(.+)/g)];
    if (statusMatches.length !== 1) {
      throw new Error(
        `Invalid Checkmate Group agent prompt: topic "${topic}"'s FAQ block must have exactly one "Status:" line, found ${statusMatches.length}.`
      );
    }
    const statusLine = statusMatches[0][1];
    const isApproved = statusLine.includes("✅ APPROVED");
    const isPending = statusLine.includes("⏳ PENDING");
    // Exclusive, not "at least one": a status line containing both tokens
    // (a botched edit merging two lines, a leftover PENDING marker never
    // removed when APPROVED was added) must not silently resolve to
    // approved just because that branch happens to be checked first.
    if (isApproved === isPending) {
      throw new Error(
        `Invalid Checkmate Group agent prompt: topic "${topic}"'s Status line ("${statusLine.trim()}") must contain exactly one of "✅ APPROVED" or "⏳ PENDING" — found ${isApproved ? "both" : "neither"}.`
      );
    }

    const wordingLabel = "Approved wording to speak verbatim:";
    const wordingIdx = block.indexOf(wordingLabel);
    if (wordingIdx === -1) {
      throw new Error(
        `Invalid Checkmate Group agent prompt: topic "${topic}"'s FAQ block has no "${wordingLabel}" line.`
      );
    }
    const wordingText = block.slice(wordingIdx + wordingLabel.length).trim();

    if (isApproved) {
      if (wordingText === "" || wordingText === FAQ_TOPIC_PLACEHOLDER_TEXT) {
        throw new Error(
          `Invalid Checkmate Group agent prompt: topic "${topic}" is marked "✅ APPROVED" but has no real wording (still the placeholder, or blank).`
        );
      }
      result[topic] = { approved: true, text: wordingText };
    } else {
      if (wordingText !== FAQ_TOPIC_PLACEHOLDER_TEXT) {
        throw new Error(
          `Invalid Checkmate Group agent prompt: topic "${topic}" is marked "⏳ PENDING" but its wording line is not the exact placeholder text ("${FAQ_TOPIC_PLACEHOLDER_TEXT}"). Either mark it "✅ APPROVED" or restore the placeholder — a pending topic must not carry unreviewed real wording.`
        );
      }
      result[topic] = { approved: false, text: null };
    }
  }
  return result;
}

const checkmateAgentPromptFaqAnswers = parseAgentPromptFaqAnswers(checkmateAgentSpokenPrompt);

for (const topic of APPROVED_FAQ_TOPICS) {
  const backend = faqApprovedAnswers[topic];
  const prompt = checkmateAgentPromptFaqAnswers[topic];
  if (backend.approved !== prompt.approved || backend.text !== prompt.text) {
    const envKey = topic.toUpperCase();
    throw new Error(
      `FAQ configuration mismatch for topic "${topic}": config.ts ` +
        `(FAQ_ANSWER_APPROVED_${envKey}/FAQ_ANSWER_${envKey}) says ` +
        `approved=${backend.approved}, but agent/checkmate-group/system-prompt.md's ` +
        `Section 6 says approved=${prompt.approved}. These must be identical — ` +
        "the prompt file is what the live agent actually speaks; config.ts's " +
        "copy is meaningless if it disagrees. Update whichever one is stale."
    );
  }
}

const operatingDays = getValidatedDays("OPERATING_DAYS", ["Mon", "Tue", "Wed", "Thu", "Fri"]);
const operatingHoursInterval = getValidatedHoursInterval(
  "OPERATING_HOURS_START",
  "09:00",
  "OPERATING_HOURS_END",
  "18:00",
  "OPERATING_HOURS_OVERNIGHT"
);

// Buyer required questions must cover everything the qualification rule
// depends on: contact info, representation status, and at least one
// qualifying detail. An env override can add extras but can't drop these.
const buyerRequiredQuestions = getValidatedAllowedList(
  "BUYER_REQUIRED_QUESTIONS",
  [
    "name",
    "phone_number",
    "already_working_with_agent",
    "preapproval_status",
    "area",
    "budget",
    "reason_for_calling",
  ],
  ALLOWED_BUYER_QUESTIONS
);
assertContainsAll("BUYER_REQUIRED_QUESTIONS", buyerRequiredQuestions, BUYER_MANDATORY_REQUIRED_QUESTIONS);
assertContainsAtLeastOne("BUYER_REQUIRED_QUESTIONS", buyerRequiredQuestions, BUYER_MANDATORY_AT_LEAST_ONE_OF);

const buyerOptionalQuestions = getValidatedAllowedList(
  "BUYER_OPTIONAL_QUESTIONS",
  ["timeline", "financing_type", "specific_property_interest"],
  ALLOWED_BUYER_QUESTIONS,
  { allowEmpty: true }
);
assertDisjoint(
  "BUYER_REQUIRED_QUESTIONS",
  buyerRequiredQuestions,
  "BUYER_OPTIONAL_QUESTIONS",
  buyerOptionalQuestions
);

// Cross-field check: the buyer qualification rule disqualifies a buyer
// already working with another agent, which requires actually asking the
// question. BUYER_ASK_HAS_AGENT="false" while that dependency exists is a
// direct contradiction, not a placeholder-approval issue — so it fails
// startup unconditionally, in every APP_MODE.
const askWhetherBuyerHasAgent = getEnvBool("BUYER_ASK_HAS_AGENT", true);
if (BUYER_QUALIFICATION_RULE.disqualifyIfAlreadyWorkingWithAgent && !askWhetherBuyerHasAgent) {
  throw new Error(
    'Invalid configuration: BUYER_ASK_HAS_AGENT is "false", but the buyer qualification rule depends on knowing whether the buyer already has an agent. Set BUYER_ASK_HAS_AGENT="true", or this contradicts the documented qualification rule.'
  );
}

const sellerRequiredQuestions = getValidatedAllowedList(
  "SELLER_REQUIRED_QUESTIONS",
  [
    "name",
    "phone_number",
    "property_address",
    "reason_for_selling_or_timeline",
    "already_listed_with_agent",
  ],
  ALLOWED_SELLER_QUESTIONS
);
assertContainsAll("SELLER_REQUIRED_QUESTIONS", sellerRequiredQuestions, SELLER_MANDATORY_REQUIRED_QUESTIONS);

const sellerAskPropertyConditionOrValue = getEnvBool("SELLER_ASK_CONDITION_OR_VALUE", false);

// Appointment scheduling and CRM integration are the same shape of problem
// ANSWER_MODE's RESERVED_FUTURE_ANSWER_MODES solves: a well-formed,
// documented feature flag with zero implementation behind it. No calendar
// client and no CRM client exist anywhere in this codebase — merely
// requiring a configured CALENDAR_SYSTEM/CRM_PROVIDER (the previous check
// here) would let startup succeed while the flag silently does nothing.
// So both flags are rejected outright whenever set to "true", in every
// APP_MODE, until Phase 6+ actually builds the corresponding integration
// and this check is replaced with a real one.
const aiSchedulesAppointments = getEnvBool("AI_SCHEDULES_APPOINTMENTS", false);
if (aiSchedulesAppointments) {
  throw new Error(
    'Invalid configuration: AI_SCHEDULES_APPOINTMENTS is "true", but appointment scheduling is reserved for a future phase — no calendar client exists anywhere in this codebase yet. Set AI_SCHEDULES_APPOINTMENTS="false" until Phase 6+ actually builds the integration.'
  );
}
// Informational only for now — read and exposed so a calendar system name
// can be pre-configured ahead of Phase 6, but it has no effect: the flag
// above can never be "true" yet, so nothing currently consumes this value.
const calendarSystem = getEnvString("CALENDAR_SYSTEM", "");

const crmEnabled = getEnvBool("CRM_ENABLED", false);
if (crmEnabled) {
  throw new Error(
    'Invalid configuration: CRM_ENABLED is "true", but CRM integration is reserved for a future phase — no CRM client exists anywhere in this codebase yet. Set CRM_ENABLED="false" until Phase 6+ actually builds the integration.'
  );
}
// Informational only for now — same reasoning as calendarSystem above.
const crmProvider = getEnvString("CRM_PROVIDER", "");

// By extension, leads can never legitimately auto-enter a CRM that itself
// can never be enabled yet. If CRM_ENABLED="true" — with or without
// LEADS_AUTO_ENTER_CRM also set — the CRM_ENABLED check above already threw
// before execution reaches here. This check only ever fires for the one
// remaining case, CRM_ENABLED="false" (its only possible value at this
// point) together with LEADS_AUTO_ENTER_CRM="true", where it throws its own
// message specific to LEADS_AUTO_ENTER_CRM instead of leaving that
// combination unexplained.
const leadsAutoEnterCrm = getEnvBool("LEADS_AUTO_ENTER_CRM", false);
if (leadsAutoEnterCrm && !crmEnabled) {
  throw new Error(
    'Invalid configuration: LEADS_AUTO_ENTER_CRM is "true" but CRM_ENABLED is "false" — leads cannot auto-enter a CRM that isn\'t enabled, and CRM integration itself is currently rejected as reserved for a future phase (see above). Set LEADS_AUTO_ENTER_CRM="false".'
  );
}

// Hoisted so the automated-disclosure consistency check below can use them
// before config.callHandling exists.
const businessName = getValidatedNonEmptyString("BUSINESS_NAME", "Checkmate Group");
const callGreeting = getValidatedNonEmptyString(
  "CALL_GREETING",
  "Thank you for calling Checkmate Group, this is an automated assistant. How can I help you today?"
);
const identifiesAsAutomatedAssistant = getEnvBool("IDENTIFIES_AS_AUTOMATED", true);

// The disclosure boolean and the actual spoken greeting must agree in BOTH
// directions — otherwise the two could silently contradict each other.
// Case-insensitive throughout: this is spoken/natural text, not a
// machine-readable format, so a capitalization difference alone shouldn't
// fail startup. Same "required substring" shape as the business-hours FAQ
// check below, just phrase-based instead of hours-based.
const REQUIRED_AUTOMATED_DISCLOSURE_PHRASE = getValidatedNonEmptyString(
  "REQUIRED_AUTOMATED_DISCLOSURE_PHRASE",
  "automated assistant"
);
const callGreetingContainsDisclosurePhrase = callGreeting
  .toLowerCase()
  .includes(REQUIRED_AUTOMATED_DISCLOSURE_PHRASE.toLowerCase());
// A NEGATED occurrence ("this is not an automated assistant") is always
// invalid, regardless of the boolean (audit #4, fifth pass): it either
// denies a required disclosure or claims humanity, which this product's
// hard rules forbid outright. Keyword guard only — greeting MEANING
// remains human-reviewed via the readiness fingerprint; see
// src/lib/disclosure.ts.
if (containsNegatedDisclosurePhrase(callGreeting, REQUIRED_AUTOMATED_DISCLOSURE_PHRASE)) {
  throw new Error(
    `Invalid configuration: CALL_GREETING contains the disclosure phrase ("${REQUIRED_AUTOMATED_DISCLOSURE_PHRASE}") in a NEGATED form — a greeting that denies being automated is never valid: it either withholds a required disclosure or claims to be human, which this product forbids.`
  );
}
if (identifiesAsAutomatedAssistant && !callGreetingContainsDisclosurePhrase) {
  throw new Error(
    `Invalid configuration: IDENTIFIES_AS_AUTOMATED is "true", but CALL_GREETING does not contain the required disclosure phrase ("${REQUIRED_AUTOMATED_DISCLOSURE_PHRASE}", case-insensitive). Update CALL_GREETING to include this phrase, set REQUIRED_AUTOMATED_DISCLOSURE_PHRASE to match the actual wording used, or set IDENTIFIES_AS_AUTOMATED="false" if the greeting genuinely doesn't disclose this.`
  );
}
// The reverse contradiction: the config claims the AI does NOT identify as
// automated, but the greeting discloses it anyway. A caller would actually
// hear the disclosure regardless of what the boolean says downstream code
// might rely on it for — same underlying risk as the true-case check above,
// just the other direction.
if (!identifiesAsAutomatedAssistant && callGreetingContainsDisclosurePhrase) {
  throw new Error(
    `Invalid configuration: IDENTIFIES_AS_AUTOMATED is "false", but CALL_GREETING contains the disclosure phrase ("${REQUIRED_AUTOMATED_DISCLOSURE_PHRASE}", case-insensitive) anyway — the caller would hear an automation disclosure the config claims doesn't happen. Remove the phrase from CALL_GREETING, or set IDENTIFIES_AS_AUTOMATED="true" if the greeting genuinely does disclose this.`
  );
}

// The configured business name must actually appear in what callers hear —
// otherwise BUSINESS_NAME could drift out of sync with the greeting
// entirely (e.g. renamed in one place and not the other). Same
// "required substring, case-insensitive" shape as the disclosure-phrase
// check above.
if (!callGreeting.toLowerCase().includes(businessName.toLowerCase())) {
  throw new Error(
    `Invalid configuration: CALL_GREETING does not contain BUSINESS_NAME ("${businessName}", case-insensitive). Update CALL_GREETING to mention the business by name, or update BUSINESS_NAME to match the name actually used in the greeting.`
  );
}

// Hoisted so the business-hours FAQ consistency check below can use it
// before config.callHandling.timeZone exists.
const businessTimeZone = getEnvTimeZone("BUSINESS_TIME_ZONE", "America/New_York");

// The business_hours FAQ answer must actually say the current runtime
// hours, or a caller could be told something the schedule no longer
// matches. Rather than fragile free-text parsing, this requires the
// approved answer text to contain the canonical rendered hours string
// verbatim — tone/wording around it stays fully editable, but the hours
// themselves can't silently drift out of sync with callHandling.operatingHours.
function formatOperatingHoursSummary(
  days: readonly string[],
  start: string,
  end: string,
  overnight: boolean,
  timeZone: string
): string {
  const direction = overnight ? `${start}–${end} (overnight)` : `${start}–${end}`;
  return `${days.join(", ")} ${direction} ${timeZone}`;
}

const businessHoursSummary = formatOperatingHoursSummary(
  operatingDays,
  operatingHoursInterval.start,
  operatingHoursInterval.end,
  operatingHoursInterval.overnight,
  businessTimeZone
);
const businessHoursFaqAnswer = faqApprovedAnswers.business_hours;
if (
  businessHoursFaqAnswer.approved &&
  businessHoursFaqAnswer.text &&
  !businessHoursFaqAnswer.text.includes(businessHoursSummary)
) {
  throw new Error(
    `Invalid FAQ configuration for topic "business_hours": FAQ_ANSWER_BUSINESS_HOURS does not contain the current runtime hours summary ("${businessHoursSummary}"). To keep the spoken answer from drifting out of sync with the runtime schedule, the answer text must include this exact string verbatim — update FAQ_ANSWER_BUSINESS_HOURS, or update the operating-hours configuration to match.`
  );
}

export const config = {
  callHandling: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    businessName,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    greeting: callGreeting,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — CALL_GREETING is required (above) to
    // contain requiredAutomatedDisclosurePhrase below when this is true, and
    // required NOT to contain it when this is false — the boolean and the
    // actual spoken words can't silently contradict each other either way.
    identifiesAsAutomatedAssistant,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — the substring CALL_GREETING is
    // checked against, case-insensitively, above. Part of the readiness
    // fingerprint: weakening this to a trivial/easily-satisfied phrase must
    // invalidate a prior signoff, the same as changing the greeting itself.
    requiredAutomatedDisclosurePhrase: REQUIRED_AUTOMATED_DISCLOSURE_PHRASE,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — governs whether/when calls are
    // answered. Required, no default — see ANSWER_MODES above.
    answerMode,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — defaults to false (no recording)
    // until explicitly approved; requires legal/consent review before flipping.
    callsRecorded,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — IANA zone for operating hours below.
    timeZone: businessTimeZone,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — labeling/reference hours only; does
    // NOT control call answering (see answerMode above).
    operatingHours: {
      days: operatingDays,
      start: operatingHoursInterval.start,
      end: operatingHoursInterval.end,
      overnight: operatingHoursInterval.overnight,
      dayOwnershipRule: operatingHoursInterval.dayOwnershipRule,
    },
  },

  notifications: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — "sms", "email", or both only.
    channels: notificationChannels,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — "unclear" included by default: an
    // ambiguous/uncertain classification should still notify Bo, not be
    // silently suppressed just because the AI couldn't classify the caller.
    notifyOnCategories: getValidatedAllowedList(
      "NOTIFY_ON_CATEGORIES",
      ["buyer", "seller", "existing_client", "vendor", "unclear"],
      ALLOWED_CALLER_CATEGORIES
    ),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    urgentCategories: getValidatedAllowedList(
      "URGENT_CATEGORIES",
      ["existing_client_urgent", "callback_from_bo"],
      ALLOWED_URGENT_CATEGORIES
    ),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — fake placeholder; strict E.164; required non-blank if "sms" is active
    recipientPhone: notificationRecipientPhone,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — fake placeholder; strict email format; required non-blank if "email" is active
    recipientEmail: notificationRecipientEmail,
  },

  buyerQualification: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — must include name, phone_number,
    // already_working_with_agent, and at least one of preapproval_status/
    // timeline; enforced unconditionally, cannot be weakened via env config.
    requiredQuestions: buyerRequiredQuestions,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    optionalQuestions: buyerOptionalQuestions,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — must be true; see the cross-field
    // check above (BUYER_ASK_HAS_AGENT="false" fails startup).
    askWhetherBuyerHasAgent,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — see BUYER_QUALIFICATION_RULE_APPROVED;
    // this is NOT "all required questions answered" — qualification also
    // requires the caller not already be working with another agent, plus
    // at least one of requiresAtLeastOneOf.
    qualifiedLeadRule: BUYER_QUALIFICATION_RULE,
  },

  sellerQualification: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — must include name, phone_number,
    // property_address, and already_listed_with_agent; enforced
    // unconditionally, cannot be weakened via env config.
    requiredQuestions: sellerRequiredQuestions,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    askPropertyConditionOrValue: sellerAskPropertyConditionOrValue,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — see SELLER_QUALIFICATION_RULE_APPROVED;
    // this is NOT "all required questions answered" — qualification also
    // requires the property not already be listed with another agent.
    qualifiedLeadRule: SELLER_QUALIFICATION_RULE,
  },

  faq: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — exactly Section 12's list, no more, no
    // less. Fixed constant, not configurable via environment variables.
    approvedTopics: APPROVED_FAQ_TOPICS,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — each topic is either approved with
    // real text, or unavailable (never placeholder text masquerading as approved).
    approvedAnswers: faqApprovedAnswers,
    // Fixed constant, not configurable — see UNAPPROVED_FAQ_RESPONSE above.
    // Required verbatim fallback for unapproved and unknown questions
    // (including legal/tax/financial/lending advice, which is never approved).
    unapprovedQuestionResponse: UNAPPROVED_FAQ_RESPONSE,
    // Deterministic SHA-256 fingerprint of the exact topic+answer set (NOT a
    // manually-bumped version string). Changes automatically if any answer's
    // wording changes, or a topic's approval state flips. The readiness gate
    // requires the deployment to declare this same fingerprint.
    fingerprint: faqFingerprint,
    // The exact hours string FAQ_ANSWER_BUSINESS_HOURS must contain verbatim
    // — see the consistency check above. Exposed so anyone writing/reviewing
    // that answer knows precisely what substring is required.
    businessHoursSummary,
  },

  appointmentsAndCrm: {
    // ⚠️ RESERVED FOR A FUTURE PHASE — see cross-field check above:
    // AI_SCHEDULES_APPOINTMENTS="true" fails startup unconditionally, in
    // every APP_MODE, until Phase 6+ builds a real calendar client. Always
    // false until then.
    aiSchedulesAppointments,
    // Informational only for now — see cross-field check above. Nothing
    // currently consumes this value, since aiSchedulesAppointments can
    // never be true yet.
    calendarSystem,
    // ⚠️ RESERVED FOR A FUTURE PHASE — see cross-field check above:
    // CRM_ENABLED="true" fails startup unconditionally, in every APP_MODE,
    // until Phase 6+ builds a real CRM client. Always false until then.
    crmEnabled,
    // Informational only for now — see cross-field check above. Nothing
    // currently consumes this value, since crmEnabled can never be true yet.
    crmProvider,
    // ⚠️ RESERVED FOR A FUTURE PHASE — see cross-field check above: requires
    // CRM_ENABLED="true", which is itself currently rejected. Always false
    // until CRM integration is actually built.
    leadsAutoEnterCrm,
  },

  data: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — needs legal review before treated as
    // final. Validated as a whole number of days between 1 and 3650 (10 years).
    retentionDays: getValidatedRetentionDays("DATA_RETENTION_DAYS", 90, {
      min: 1,
      max: 3650,
    }),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — defaults to false; must match
    // callsRecorded exactly (see recording invariant check above).
    storeRecordings,
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    storeTranscripts: getEnvBool("STORE_TRANSCRIPTS", true),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    storeSummaries: getEnvBool("STORE_SUMMARIES", true),
    // Exposed so the env↔DB consistency check (audit #4, third pass) can
    // compare it against businesses.recording_legal_review_confirmed —
    // the readiness gate below still reads the env var directly for its
    // own fail-closed check.
    recordingLegalReviewConfirmed: getEnvBool("RECORDING_LEGAL_REVIEW_CONFIRMED", false),
  },
} as const;

export type PilotConfig = typeof config;

// The only sanctioned way to read an FAQ answer. Accepts arbitrary runtime
// input (e.g. a topic string coming off a webhook payload) and NEVER throws:
// unknown, malformed, or non-string input all resolve to the same mandated
// refusal response rather than raising an error or exposing unapproved text.
export function getApprovedFaqAnswer(topic: string): string {
  if (typeof topic !== "string") {
    return UNAPPROVED_FAQ_RESPONSE;
  }
  const normalized = topic.trim();
  if (!isApprovedFaqTopic(normalized)) {
    return UNAPPROVED_FAQ_RESPONSE;
  }
  const entry = config.faq.approvedAnswers[normalized];
  return entry.approved && entry.text ? entry.text : UNAPPROVED_FAQ_RESPONSE;
}

// ---------------------------------------------------------------------------
// Recording/retention policy fingerprint — binds legal-review confirmation
// to the actual policy
// ---------------------------------------------------------------------------
//
// The same pattern used for the FAQ and readiness fingerprints: a
// deterministic SHA-256 digest of exactly the settings a legal/consent
// review is actually confirming (whether calls are recorded, whether that
// recording is stored, whether transcripts/summaries are stored, and the
// retention period). If any of these change after RECORDING_LEGAL_REVIEW_CONFIRMED
// was set, this digest changes too, and the readiness gate requires
// re-confirmation against the new value — a stale confirmation from before
// the change can no longer silently satisfy the gate.
function computeRecordingPolicyFingerprint(): string {
  const parts: Array<[string, string]> = [
    ["callsRecorded", String(config.callHandling.callsRecorded)],
    ["storeRecordings", String(config.data.storeRecordings)],
    ["storeTranscripts", String(config.data.storeTranscripts)],
    ["storeSummaries", String(config.data.storeSummaries)],
    ["retentionDays", String(config.data.retentionDays)],
    // Audit #11 (2026-08-12 second batch): consent/disclosure state is
    // part of what a legal review of recording actually approves —
    // whether the caller is told they're talking to an automated system,
    // and the exact reviewed wording of that disclosure. Changing either
    // must invalidate the legal confirmation, not just Bo's readiness
    // signoff (a different approval by a different approver). The
    // greeting itself is deliberately NOT hashed here: the
    // identifiesAsAutomatedAssistant/greeting consistency checks above
    // already refuse to load any greeting that drops (or smuggles in)
    // the disclosure phrase, so binding the boolean + phrase transitively
    // pins the disclosure property of the greeting without making every
    // greeting wording tweak a legal-review event.
    ["identifiesAsAutomatedAssistant", String(config.callHandling.identifiesAsAutomatedAssistant)],
    ["requiredAutomatedDisclosurePhrase", config.callHandling.requiredAutomatedDisclosurePhrase],
  ];
  const canonical = JSON.stringify(parts);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

const recordingPolicyFingerprint = computeRecordingPolicyFingerprint();

// Exposed for the approval workflow so operators can obtain the exact value
// legal/consent review must approve without parsing an error message.
export const computedRecordingPolicyFingerprint = recordingPolicyFingerprint;

// ---------------------------------------------------------------------------
// Readiness fingerprint — binds signoff to the actual configuration
// ---------------------------------------------------------------------------
//
// A deterministic HMAC-SHA-256 digest of every safety-critical setting Bo is
// actually approving: greeting, hours, notification rules, qualification
// rules/questions, appointment/CRM settings, recording choices, retention,
// and the FAQ fingerprint. Changing ANY of these changes this digest, which
// automatically invalidates a previously-approved signoff (the deployment's
// stale approved-fingerprint env var will no longer match). Deliberately a
// single local hash — no database, no external approval service.
//
// A keyed HMAC binds the fingerprint to the complete contact destinations
// without making their low-entropy values recoverable by brute force from a
// public digest. Staging/production require an explicit high-entropy key;
// development/test use a fixed non-secret key solely for local reproducibility.
const READINESS_FINGERPRINT_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

// True only if `value` is well-formed base64 (correct alphabet, correct
// padding, round-trips cleanly through decode+re-encode) AND decodes to at
// least `minBytes` bytes. A merely long-enough ASCII string that isn't
// actually valid base64 (e.g. a passphrase) must NOT pass this check.
function isValidBase64WithMinBytes(value: string, minBytes: number): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) return false;
  return decoded.length >= minBytes;
}

// Defense-in-depth ONLY: catches obviously-not-random values that would
// otherwise pass the format check above — all one character (all zeros,
// all f's, ...), the whole key being a short unit repeated (e.g.
// "0123456789abcdef" x4), or a monotonic ascending/descending hex run.
// This is NOT an entropy check and cannot be one — no code-level check can
// verify a value is genuinely random. It only rules out a few extremely
// common placeholder shapes; a merely low-quality but non-obvious key would
// still pass. Real randomness requires generating the key with
// `openssl rand -hex 32`.
function looksObviouslyWeak(raw: string): boolean {
  const value = raw.toLowerCase();

  // The whole string is a short unit repeated — period 1 (all one
  // character, e.g. all zeros/f's) is just the smallest case of this.
  for (let period = 1; period <= Math.floor(value.length / 2); period++) {
    if (value.length % period !== 0) continue;
    const unit = value.slice(0, period);
    if (unit.repeat(value.length / period) === value) return true;
  }

  // A monotonic ascending or descending run across every hex nibble (e.g.
  // "0123456789abcdef0123456789abcdef...", wrapping mod 16).
  if (/^[0-9a-f]+$/.test(value)) {
    const nibbles = [...value].map((ch) => parseInt(ch, 16));
    const ascending = nibbles.every((n, i) => i === 0 || n === (nibbles[i - 1] + 1) % 16);
    const descending = nibbles.every((n, i) => i === 0 || n === (nibbles[i - 1] + 15) % 16);
    if (ascending || descending) return true;
  }

  return false;
}

// Must be either exactly 64 hex characters (e.g. `openssl rand -hex 32`) or
// base64 decoding to at least 32 bytes (e.g. `openssl rand -base64 32`).
// Anything else is rejected even if it's 32+ characters long — length alone
// doesn't guarantee the value is actual high-entropy key material rather
// than, say, a memorable passphrase.
function getValidatedReadinessFingerprintKey(): string {
  const raw = process.env.READINESS_FINGERPRINT_HMAC_KEY;

  if (raw === undefined || raw === "") {
    if (!isReadinessGateRequired) {
      return "development-only-readiness-fingerprint-key";
    }
    throw new Error(
      "READINESS_FINGERPRINT_HMAC_KEY is required in staging/production. Must be either exactly 64 hexadecimal characters or base64 decoding to at least 32 bytes — generate one with `openssl rand -hex 32`."
    );
  }

  if (READINESS_FINGERPRINT_HEX_PATTERN.test(raw) || isValidBase64WithMinBytes(raw, 32)) {
    if (looksObviouslyWeak(raw)) {
      throw new Error(
        "Invalid value for READINESS_FINGERPRINT_HMAC_KEY: this value is well-formed but looks like an obviously non-random placeholder (all one character, a short repeated pattern, or a simple sequential run) rather than real key material. Generate a genuinely random key with `openssl rand -hex 32`."
      );
    }
    return raw;
  }

  throw new Error(
    "Invalid value for READINESS_FINGERPRINT_HMAC_KEY: must be either exactly 64 hexadecimal characters or valid base64 decoding to at least 32 bytes (e.g. generate with `openssl rand -hex 32`)."
  );
}

const readinessFingerprintKey = getValidatedReadinessFingerprintKey();

function computeReadinessFingerprint(): string {
  const parts: Array<[string, string]> = [
    ["businessName", config.callHandling.businessName],
    ["greeting", config.callHandling.greeting],
    ["identifiesAsAutomatedAssistant", String(config.callHandling.identifiesAsAutomatedAssistant)],
    ["requiredAutomatedDisclosurePhrase", config.callHandling.requiredAutomatedDisclosurePhrase],
    ["answerMode", config.callHandling.answerMode],
    ["callsRecorded", String(config.callHandling.callsRecorded)],
    ["timeZone", config.callHandling.timeZone],
    ["operatingHours.days", config.callHandling.operatingHours.days.join(",")],
    ["operatingHours.start", config.callHandling.operatingHours.start],
    ["operatingHours.end", config.callHandling.operatingHours.end],
    ["operatingHours.overnight", String(config.callHandling.operatingHours.overnight)],
    ["notificationChannels", config.notifications.channels.join(",")],
    ["notifyOnCategories", config.notifications.notifyOnCategories.join(",")],
    ["urgentCategories", config.notifications.urgentCategories.join(",")],
    ["notificationRecipientPhone", config.notifications.recipientPhone],
    ["notificationRecipientEmail", config.notifications.recipientEmail],
    // DELIBERATELY ABSENT: buyerRequiredQuestions, buyerOptionalQuestions,
    // sellerRequiredQuestions, sellerAskPropertyConditionOrValue. Those
    // env values are documentation of intent, not enforcement — nothing
    // at runtime makes the agent ask (or skip) a question based on them;
    // the spoken prompt (agent/checkmate-group/system-prompt.md, hashed
    // below as checkmateAgentPromptFingerprint) is the single source of
    // truth for what the agent asks. A fingerprint that certifies a
    // policy the system doesn't apply is worse than no fingerprint
    // (audit finding #20, 2026-08-12). The qualification-rule entries
    // below STAY: isBuyerQualified/isSellerQualified genuinely enforce
    // them. buyerAskWhetherHasAgent remains for now (same unenforced
    // class — flagged for the same treatment, pending a decision).
    ["buyerAskWhetherHasAgent", String(config.buyerQualification.askWhetherBuyerHasAgent)],
    [
      "buyerDisqualifyIfAlreadyWorkingWithAgent",
      String(config.buyerQualification.qualifiedLeadRule.disqualifyIfAlreadyWorkingWithAgent),
    ],
    [
      "buyerRequiredForQualification",
      config.buyerQualification.qualifiedLeadRule.requiredForQualification.join(","),
    ],
    [
      "buyerRequiresAtLeastOneOf",
      config.buyerQualification.qualifiedLeadRule.requiresAtLeastOneOf.join(","),
    ],
    [
      "sellerDisqualifyIfAlreadyListedWithAgent",
      String(config.sellerQualification.qualifiedLeadRule.disqualifyIfAlreadyListedWithAgent),
    ],
    [
      "sellerRequiredForQualification",
      config.sellerQualification.qualifiedLeadRule.requiredForQualification.join(","),
    ],
    ["aiSchedulesAppointments", String(config.appointmentsAndCrm.aiSchedulesAppointments)],
    ["calendarSystem", config.appointmentsAndCrm.calendarSystem],
    ["crmEnabled", String(config.appointmentsAndCrm.crmEnabled)],
    ["crmProvider", config.appointmentsAndCrm.crmProvider],
    ["leadsAutoEnterCrm", String(config.appointmentsAndCrm.leadsAutoEnterCrm)],
    ["recordingPolicyFingerprint", recordingPolicyFingerprint],
    ["faqFingerprint", config.faq.fingerprint],
    ["checkmateAgentPromptFingerprint", checkmateAgentPromptFingerprint],
    // Every registered live agent's spoken prompt (review pass 18, #2).
    ["registeredAgentPromptFingerprints", registeredAgentPromptFingerprints],
  ];
  const canonical = JSON.stringify(parts);
  return createHmac("sha256", readinessFingerprintKey)
    .update(canonical, "utf8")
    .digest("hex");
}

const readinessFingerprint = computeReadinessFingerprint();

// Exposed for the approval workflow so operators can obtain the exact value
// Bo must approve without parsing an error message.
export const computedReadinessFingerprint = readinessFingerprint;

// ---------------------------------------------------------------------------
// Staging / production readiness gate
// ---------------------------------------------------------------------------
//
// Structural validation above (malformed values, contradictions) runs in
// every APP_MODE. This gate additionally blocks `staging` and `production`
// startup while values are still placeholders, fake, missing, or unapproved
// — `development` and `test` are unaffected and may keep every placeholder.
//
// Logging a warning is not enough here: any failure throws and stops startup.

function assertReadinessGate(): void {
  if (!isReadinessGateRequired) return;

  const problems: string[] = [];

  // Binds Bo's signoff to the actual configuration: BOTH an explicit "yes"
  // AND a matching fingerprint of the safety-critical settings are required.
  // Any material change (greeting, hours, notification rules,
  // qualification rules, recording choices, retention, FAQ content)
  // recomputes the fingerprint and silently invalidates a stale signoff.
  if (!getEnvBool("BO_READINESS_SIGNOFF", false)) {
    problems.push(
      `BO_READINESS_SIGNOFF must be set to "true" — Bo has not confirmed this configuration is ready for ${appMode}.`
    );
  }
  const deployedReadinessFingerprint = getEnvString("READINESS_APPROVED_FINGERPRINT", "").trim().toLowerCase();
  if (deployedReadinessFingerprint !== readinessFingerprint) {
    problems.push(
      `READINESS_APPROVED_FINGERPRINT does not match the current configuration fingerprint (expected "${readinessFingerprint}", got ${
        deployedReadinessFingerprint === "" ? "nothing" : `"${deployedReadinessFingerprint}"`
      }). Any change to greeting, hours, notification rules, qualification rules, recording choices, retention, or FAQ content invalidates a previous signoff — get Bo to re-approve the new fingerprint.`
    );
  }

  const recipientPhoneNormalized = config.notifications.recipientPhone.trim();
  if (
    config.notifications.channels.includes("sms") &&
    recipientPhoneNormalized === PLACEHOLDER_RECIPIENT_PHONE
  ) {
    problems.push(
      `NOTIFICATION_RECIPIENT_PHONE is still the fake placeholder number (${PLACEHOLDER_RECIPIENT_PHONE}).`
    );
  }

  const recipientEmailNormalized = config.notifications.recipientEmail.trim().toLowerCase();
  if (
    config.notifications.channels.includes("email") &&
    recipientEmailNormalized === PLACEHOLDER_RECIPIENT_EMAIL.toLowerCase()
  ) {
    problems.push(
      `NOTIFICATION_RECIPIENT_EMAIL is still the fake placeholder address (${PLACEHOLDER_RECIPIENT_EMAIL}).`
    );
  }

  // Deliberately NOT a blocking condition: launching with some FAQ topics
  // still unapproved is an accepted pilot decision, not a readiness gap.
  // An unapproved topic's caller-facing behavior is already safe by
  // construction — getApprovedFaqAnswer() routes it to the fixed
  // UNAPPROVED_FAQ_RESPONSE fallback, never invented or partial wording —
  // so there is nothing here that specifically needs Bo's sign-off beyond
  // what the checks below already require. The FAQ fingerprint checks
  // immediately below (FAQ_FINGERPRINT_APPROVED_BY_BO +
  // FAQ_APPROVED_FINGERPRINT) still cover this: the fingerprint is
  // computed over every topic's exact {approved, text} state (including
  // which topics are still unapproved — see computeFaqFingerprint), so
  // Bo's sign-off is still bound to the exact current mix of approved and
  // pending topics, not just to the approved ones. A previously-signed-off
  // deployment that later approves (or un-approves) a topic still
  // correctly invalidates the stale fingerprint and re-blocks startup —
  // this only removes the redundant, separate "every topic must be
  // approved" requirement, not sign-off itself.

  // FAQ content-fingerprint integrity: the deployment must declare the same
  // fingerprint as the current source/configured answer set AND have
  // explicit Bo sign-off on it. Blank, unknown, or mismatched fingerprints
  // all fail — deliberately simple (one digest), not an approval database.
  const deployedFaqFingerprint = getEnvString("FAQ_APPROVED_FINGERPRINT", "").trim().toLowerCase();
  const faqFingerprintApprovedByBo = getEnvBool("FAQ_FINGERPRINT_APPROVED_BY_BO", false);
  if (!faqFingerprintApprovedByBo) {
    problems.push(
      `FAQ_FINGERPRINT_APPROVED_BY_BO must be set to "true" — Bo has not approved FAQ content fingerprint "${config.faq.fingerprint}".`
    );
  }
  if (deployedFaqFingerprint !== config.faq.fingerprint) {
    problems.push(
      `FAQ_APPROVED_FINGERPRINT does not match the current FAQ content fingerprint (expected "${config.faq.fingerprint}", got ${
        deployedFaqFingerprint === "" ? "nothing" : `"${deployedFaqFingerprint}"`
      }). If any FAQ answer changed, get Bo's approval on the new fingerprint first.`
    );
  }

  // Buyer/seller qualified-lead business rules require their own explicit
  // sign-off, independent of the general BO_READINESS_SIGNOFF above.
  if (!config.buyerQualification.qualifiedLeadRule.approved) {
    problems.push(
      'BUYER_QUALIFICATION_RULE_APPROVED must be set to "true" — Bo has not confirmed the buyer qualified-lead definition.'
    );
  }
  if (!config.sellerQualification.qualifiedLeadRule.approved) {
    problems.push(
      'SELLER_QUALIFICATION_RULE_APPROVED must be set to "true" — Bo has not confirmed the seller qualified-lead definition.'
    );
  }

  // The recording invariant above guarantees callsRecorded === storeRecordings,
  // so this also covers storeRecordings. Transcript storage and summary
  // storage are each checked independently: even without audio recording,
  // storing transcripts or storing summaries both mean processing and
  // retaining call-derived content, which carries its own consent/retention
  // obligations — so either one alone requires the same legal-review
  // sign-off.
  //
  // The sign-off is bound to a fingerprint of exactly what was reviewed
  // (same pattern as the FAQ and readiness fingerprints): both the boolean
  // AND a matching RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT are required.
  // Changing CALLS_RECORDED, STORE_RECORDINGS, STORE_TRANSCRIPTS,
  // STORE_SUMMARIES, DATA_RETENTION_DAYS, IDENTIFIES_AS_AUTOMATED, or
  // REQUIRED_AUTOMATED_DISCLOSURE_PHRASE after review changes this
  // fingerprint, silently invalidating a stale confirmation.
  if (
    config.callHandling.callsRecorded ||
    config.data.storeTranscripts ||
    config.data.storeSummaries
  ) {
    if (!getEnvBool("RECORDING_LEGAL_REVIEW_CONFIRMED", false)) {
      problems.push(
        'RECORDING_LEGAL_REVIEW_CONFIRMED must be set to "true" — call recording, transcript storage, and/or summary storage is enabled, and legal/consent review must confirm the current recording/transcript/summary/retention policy before this runs.'
      );
    }
    const deployedRecordingPolicyFingerprint = getEnvString(
      "RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT",
      ""
    )
      .trim()
      .toLowerCase();
    if (deployedRecordingPolicyFingerprint !== recordingPolicyFingerprint) {
      problems.push(
        `RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT does not match the current recording/transcript/retention policy fingerprint (expected "${recordingPolicyFingerprint}", got ${
          deployedRecordingPolicyFingerprint === "" ? "nothing" : `"${deployedRecordingPolicyFingerprint}"`
        }). Changing CALLS_RECORDED, STORE_RECORDINGS, STORE_TRANSCRIPTS, STORE_SUMMARIES, DATA_RETENTION_DAYS, IDENTIFIES_AS_AUTOMATED, or REQUIRED_AUTOMATED_DISCLOSURE_PHRASE invalidates a previous legal review — get it re-confirmed against the new fingerprint.`
      );
    }
  }

  // Every ENABLED notification channel must resolve to a real,
  // credentialed provider — "none" must never quietly pass readiness
  // while NOTIFICATION_CHANNELS promises that channel will deliver.
  // resolveConfiguredProviders is the exact resolution the sender worker
  // runs: an unknown provider name or a selected provider with missing/
  // malformed credentials throws (collected as a problem below), and
  // "none" resolves that channel's provider to null. Credential VALIDITY
  // against the live provider API is a runtime concern the sender's
  // auth-failure deferral already handles; this gate enforces the same
  // standard as every other check here — configured, well-formed, and
  // impossible to mistake for healthy when absent.
  try {
    const providers = resolveConfiguredProviders();
    if (config.notifications.channels.includes("sms") && providers.sms === null) {
      problems.push(
        'NOTIFICATION_CHANNELS enables "sms" but NOTIFICATION_SMS_PROVIDER is "none" — every enabled channel requires a real, credentialed provider (set NOTIFICATION_SMS_PROVIDER=twilio with its credentials, or remove "sms" from NOTIFICATION_CHANNELS).'
      );
    }
    if (config.notifications.channels.includes("email") && providers.email === null) {
      problems.push(
        'NOTIFICATION_CHANNELS enables "email" but NOTIFICATION_EMAIL_PROVIDER is "none" — every enabled channel requires a real, credentialed provider (set NOTIFICATION_EMAIL_PROVIDER=sendgrid with its credentials, or remove "email" from NOTIFICATION_CHANNELS).'
      );
    }
  } catch (err) {
    problems.push(
      `Notification provider configuration is invalid: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (problems.length > 0) {
    throw new Error(
      `${appMode} readiness check failed — startup aborted. Resolve the following before running in ${appMode}:\n- ${problems.join("\n- ")}`
    );
  }
}

assertReadinessGate();
