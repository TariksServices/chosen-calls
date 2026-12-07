/**
 * Live ElevenLabs agent vs. approved-state consistency (audit #1 and #2,
 * 2026-08-13 fourth pass).
 *
 * The approval chain binds version_id strings and (via scripts/
 * verify-agent-prompt.ts) proves prompt content on demand — but two gaps
 * remained:
 *   - #1: ElevenLabs' own platform settings (whether it records call
 *     audio, how long it retains conversation data) live entirely
 *     outside this codebase. The live agent was found with record_voice
 *     TRUE and retention_days -1 (keep forever) while the approved
 *     policy is recording-off/90-day retention — the platform holding
 *     audio the business never approved, invisibly to every local gate.
 *   - #2: the prompt-binding check was operator-invoked only; nothing at
 *     runtime ever re-verified it, so a drifted live agent could answer
 *     calls indefinitely while /health stayed green.
 *
 * This module closes both: evaluateLiveAgent() is the single, pure
 * definition of "does the live agent match what was approved" —
 * version binding, prompt content, disclosure greeting, recording and
 * retention state — shared by the operator script AND a cached runtime
 * check that /health reports (and degrades on, in gated environments).
 *
 * Failure-mode split (revised for audit #2, fifth pass): a PROVEN
 * mismatch always blocks in gated environments — /health degrades AND
 * the request gate refuses processing. A check that could not RUN is
 * split by cause: a missing API key is operator configuration, blocked
 * immediately; a transient failure (API unreachable, malformed
 * response) gets a bounded grace window (LIVE_AGENT_ERROR_GRACE_MS) so
 * an ordinary third-party blip never flaps the service, but a
 * persistent inability to verify recording/disclosure state cannot be
 * ridden indefinitely — after the window, "can't verify" stops counting
 * as healthy. The webhook approval gate still rejects unapproved
 * versions per-payload regardless of any of this.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import { containsDisclosurePhrase, containsNegatedDisclosurePhrase } from "./disclosure";

const SPOKEN_START = "<!-- spoken-prompt:start -->";
const SPOKEN_END = "<!-- spoken-prompt:end -->";
const ELEVENLABS_API_BASE = "https://api.elevenlabs.io";

// Per-agent prompt-file registry (review pass 13, 2026-09-08) — THE
// single source of truth for "which repo file is this agent's approved
// prompt", shared by the runtime check below and by
// scripts/verify-agent-prompt.ts (which imports it). Previously the
// runtime check hard-required EXACTLY ONE business with an agent_id and
// compared it against the demo prompt file only — with two live agents
// (demo + Sabrina) that check could never pass again, and the
// production flip would have blocked all request processing after the
// 6h grace window. Adding a client = adding one line here; an agent_id
// in the database with no entry FAILS verification loudly for that
// business (a mismatch, never a silent skip).
export const AGENT_PROMPT_FILES: Record<string, string> = {
  agent_3301kzecrhn3ea4rvtc06p89z10m: join(__dirname, "..", "..", "agent", "checkmate-group", "system-prompt.md"),
  // The live client's agent entry is omitted from this public archive:
  // its prompt file (agent/sabrina/) is kept private.
};

// Same extraction the paste flow performs: the region between the exact
// marker lines, with HTML comments (single- and multi-line) removed.
//
// THROWS instead of returning an empty/partial region (review pass 8):
// the markers are matched as exact lines, so a stray trailing space on a
// marker — or a deleted marker — previously made this silently return
// "". Every agent patch script feeds this result straight into a PATCH,
// so that silent "" would have replaced the live agent's entire prompt
// with nothing, and the content checks (verify:agent, /health) compare
// against the SAME extraction, so empty-vs-empty would have PASSED. A
// region that cannot be extracted unambiguously and non-emptily is now
// an error the caller must face, never a value.
export function extractSpokenPrompt(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let startCount = 0;
  let endCount = 0;
  let inPrompt = false;
  let inComment = false;
  for (const line of lines) {
    if (line === SPOKEN_START) {
      startCount += 1;
      inPrompt = true;
      continue;
    }
    if (line === SPOKEN_END) {
      endCount += 1;
      inPrompt = false;
      continue;
    }
    if (!inPrompt) continue;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    out.push(line);
  }
  if (startCount !== 1 || endCount !== 1) {
    throw new Error(
      `spoken-prompt extraction failed: expected exactly one "${SPOKEN_START}" and one "${SPOKEN_END}" marker line (exact match, nothing else on the line), found ${startCount} and ${endCount}. A drifted marker (trailing space, edit, deletion) must fail here — never silently yield an empty prompt.`
    );
  }
  const result = out.join("\n");
  if (significantLines(result).length === 0) {
    throw new Error(
      "spoken-prompt extraction failed: the marker-bounded region contains no significant lines — refusing to hand back an empty prompt."
    );
  }
  return result;
}

// Blank lines are insignificant: the ElevenLabs editor strips them from
// pasted prompts without changing what the model reads.
export function significantLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

export type LiveAgentEvaluationInputs = {
  // The parsed GET /v1/convai/agents/{id} response body.
  agent: Record<string, unknown>;
  approvedVersionId: string | null;
  requiredDisclosurePhrase: string | null;
  // The approved greeting text (businesses.greeting — itself pinned to
  // CALL_GREETING by the env<->DB drift gate). null skips the equality
  // check (callers without the value still get the disclosure checks).
  approvedGreeting: string | null;
  // The approved recording/retention policy (businesses row values).
  callsRecorded: boolean;
  dataRetentionDays: number;
  // The repo's spoken prompt region; null skips the content comparison
  // (callers that cannot read the file still get every other check).
  repoSpokenPrompt: string | null;
};

// Pure: returns every way the live agent diverges from the approved
// state, empty when fully consistent.
export function evaluateLiveAgent(inputs: LiveAgentEvaluationInputs): string[] {
  const problems: string[] = [];
  const agent = inputs.agent;

  const conversationConfig =
    typeof agent.conversation_config === "object" && agent.conversation_config !== null
      ? (agent.conversation_config as Record<string, unknown>)
      : {};
  const agentSection =
    typeof conversationConfig.agent === "object" && conversationConfig.agent !== null
      ? (conversationConfig.agent as Record<string, unknown>)
      : {};
  const promptSection =
    typeof agentSection.prompt === "object" && agentSection.prompt !== null
      ? (agentSection.prompt as Record<string, unknown>)
      : {};

  // 1. Version binding: what's live must be what the gate is armed with.
  const liveVersionId = typeof agent.version_id === "string" ? agent.version_id : null;
  if (inputs.approvedVersionId === null) {
    problems.push("approved_agent_version_id is NULL — the gate is not armed; nothing is approved");
  } else if (liveVersionId === null) {
    problems.push("live agent response carried no version_id string");
  } else if (liveVersionId !== inputs.approvedVersionId) {
    problems.push(
      `live agent version ${liveVersionId} is NOT the approved version ${inputs.approvedVersionId} — the live agent's current config was never approved (or the gate needs re-arming after a deliberate publish)`
    );
  }

  // 2. Content binding: the live prompt must match the repo's spoken region.
  const livePrompt = typeof promptSection.prompt === "string" ? promptSection.prompt : null;
  if (livePrompt === null) {
    problems.push("live agent response carried no prompt string");
  } else if (inputs.repoSpokenPrompt !== null) {
    const repoLines = significantLines(inputs.repoSpokenPrompt);
    const liveLines = significantLines(livePrompt);
    if (repoLines.length !== liveLines.length) {
      problems.push(
        `live prompt has ${liveLines.length} significant lines, repo spoken region has ${repoLines.length} — content differs`
      );
    } else {
      const firstDiff = repoLines.findIndex((line, i) => line !== liveLines[i]);
      if (firstDiff !== -1) {
        problems.push(
          `live prompt differs from the repo spoken region at significant line ${firstDiff + 1}:\n  repo: ${repoLines[firstDiff]}\n  live: ${liveLines[firstDiff]}`
        );
      }
    }
  }

  // 3. Disclosure binding: the live greeting must contain the phrase.
  const liveFirstMessage = typeof agentSection.first_message === "string" ? agentSection.first_message : null;
  const phrase = inputs.requiredDisclosurePhrase;
  if (typeof phrase === "string" && phrase.trim() !== "") {
    if (liveFirstMessage === null) {
      problems.push("live agent response carried no first_message string");
    } else if (!containsDisclosurePhrase(liveFirstMessage, phrase)) {
      problems.push(
        `live first_message does not contain the required disclosure phrase ("${phrase}", case-insensitive)`
      );
    } else if (containsNegatedDisclosurePhrase(liveFirstMessage, phrase)) {
      // Audit #4 (fifth pass): "this is not an automated assistant"
      // satisfied the substring check while telling the caller the
      // opposite — a negated occurrence is never a valid disclosure.
      problems.push(
        `live first_message contains the disclosure phrase ("${phrase}") in a NEGATED form — it denies automation instead of disclosing it`
      );
    }
  }

  // 3b. Greeting binding (2026-08-24): the live first_message must equal
  // the approved greeting text, not merely contain the disclosure
  // phrase. Found by ear, not by this check: after the demo rebrand the
  // agent still greeted with the OLD business name for hours while every
  // check here stayed green, because "automated assistant" was present
  // in both greetings. What callers hear first is approved wording, and
  // drift in it must fail loudly. Whitespace-collapsed comparison — the
  // ElevenLabs editor normalizes spacing without changing what is said.
  if (typeof inputs.approvedGreeting === "string" && inputs.approvedGreeting.trim() !== "") {
    if (liveFirstMessage === null) {
      // Review fix (2026-08-26): a missing first_message was only flagged
      // by the disclosure-phrase branch above — a business with an
      // approved greeting but no configured phrase would sail through
      // with no greeting at all. An approved greeting that cannot be
      // verified is a mismatch, not a skip.
      problems.push(
        "live agent response carried no first_message string — the approved greeting cannot be verified"
      );
    } else {
      const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
      if (collapse(liveFirstMessage) !== collapse(inputs.approvedGreeting)) {
        problems.push(
          `live first_message does not match the approved greeting text —\n  approved: ${collapse(inputs.approvedGreeting)}\n  live:     ${collapse(liveFirstMessage)}`
        );
      }
    }
  }

  // 4. Recording/retention binding (audit #1): the PLATFORM's own
  // privacy settings must match the approved policy — this is the state
  // no local config variable configures or previously even saw.
  const platformSettings =
    typeof agent.platform_settings === "object" && agent.platform_settings !== null
      ? (agent.platform_settings as Record<string, unknown>)
      : {};
  const privacy =
    typeof platformSettings.privacy === "object" && platformSettings.privacy !== null
      ? (platformSettings.privacy as Record<string, unknown>)
      : null;
  if (privacy === null) {
    problems.push("live agent response carried no platform_settings.privacy — recording state unverifiable");
  } else {
    const recordVoice = privacy.record_voice;
    if (typeof recordVoice !== "boolean") {
      problems.push("platform_settings.privacy.record_voice is not a boolean — recording state unverifiable");
    } else if (recordVoice !== inputs.callsRecorded) {
      problems.push(
        `ElevenLabs record_voice is ${recordVoice} but the approved recording policy is ${inputs.callsRecorded} — the platform is ${
          recordVoice ? "retaining call audio the business never approved" : "not recording while the policy says it should"
        } (fix in the agent's Advanced tab → Privacy Settings)`
      );
    }
    const retentionDays = privacy.retention_days;
    // Exact-equality + integer validation (audit #3, fifth pass): longer
    // retains data beyond approval; SHORTER deletes it before the
    // approved window, silently breaking delayed reconciliation and
    // audit/retrieval. NaN/fractional/negative values previously dodged
    // the old "exceeds" comparison entirely.
    if (typeof retentionDays !== "number" || !Number.isInteger(retentionDays) || retentionDays < 0) {
      if (retentionDays === -1) {
        problems.push(
          `ElevenLabs retention_days is -1 (keep forever) but the approved retention policy is ${inputs.dataRetentionDays} days (fix in the agent's Advanced tab → Data Retention)`
        );
      } else {
        problems.push(
          `platform_settings.privacy.retention_days is ${String(retentionDays)} — not a non-negative integer; retention state unverifiable`
        );
      }
    } else if (retentionDays !== inputs.dataRetentionDays) {
      problems.push(
        `ElevenLabs retention_days (${retentionDays}) does not equal the approved retention policy (${inputs.dataRetentionDays} days) — ${
          retentionDays > inputs.dataRetentionDays
            ? "the platform retains data beyond approval"
            : "the platform deletes data before the approved window, breaking delayed reconciliation and audit"
        }`
      );
    }
  }

  return problems;
}

export type LiveAgentConsistencyResult =
  | { status: "ok" }
  | { status: "mismatch"; problems: string[] }
  // The check itself could not run. notConfigured=true means an
  // OPERATOR-CREDENTIAL failure — a missing API key, or ElevenLabs
  // answering 401/403 (revoked/expired/wrong credentials don't
  // self-heal, so they get no grace window; sixth pass) — fail closed
  // immediately in gated environments. notConfigured=false means a
  // genuinely transient failure (network error, timeout, 5xx, malformed
  // response); errorSinceMs is when the CURRENT unbroken error streak
  // began — persisted in operational_state (20260814100000) so restarts
  // and free-tier spin-downs cannot reset the clock (sixth pass) — so
  // enforcement can bound how long the system runs blind.
  | { status: "error"; message: string; notConfigured: boolean; errorSinceMs: number };

// How long the system may run without a successful live-agent check
// before a gated environment stops treating "can't verify" as healthy.
// Long enough that an ordinary ElevenLabs API blip or deploy window
// never degrades anything; short enough that a broken key/permission or
// day-long outage cannot leave recording/disclosure state unverified
// indefinitely — the exact fail-open-forever gap audit #2 named.
export const LIVE_AGENT_ERROR_GRACE_MS = 6 * 3600_000;

// Pure enforcement rule shared by /health and the request gate: a PROVEN
// mismatch always blocks; an unconfigured check blocks (operator error,
// not an outage); a transient error blocks only after the grace window.
export function liveAgentStateBlocks(result: LiveAgentConsistencyResult, nowMs = Date.now()): boolean {
  if (result.status === "mismatch") return true;
  if (result.status === "error") {
    if (result.notConfigured) return true;
    return nowMs - result.errorSinceMs > LIVE_AGENT_ERROR_GRACE_MS;
  }
  return false;
}

// 10 minutes: long enough that the external API call is negligible load,
// short enough that a platform-side change (someone flipping recording
// back on in the dashboard) surfaces within one Render health-check
// cycle or two.
const LIVE_AGENT_CACHE_TTL_MS = 10 * 60_000;
let liveAgentCache: { at: number; result: LiveAgentConsistencyResult } | null = null;
// In-flight dedupe (review pass 14): concurrent callers past the TTL
// (a Render health probe plus a real request) previously each ran their
// own full check — each paying the sequential per-agent fetch latency.
// One refresh now serves every caller that arrives while it runs.
let liveAgentInFlight: Promise<LiveAgentConsistencyResult> | null = null;
// Keyed by prompt-file path (one entry per registered agent). null =
// the file was tried and is unavailable in this deployment.
const cachedRepoPrompts = new Map<string, string | null>();
// In-memory mirror of the persisted blind-streak start (null = last
// check ran to a real verdict). The DURABLE copy lives in
// operational_state under STREAK_KEY — process memory alone is not a
// real bound when Render restarts on every deploy and free-tier
// services spin down when idle (sixth pass); memory here only saves a
// re-read within one process lifetime.
let errorStreakSinceMs: number | null = null;

const STREAK_KEY = "live_agent_check_error_streak";

export function resetLiveAgentConsistencyForTests(): void {
  liveAgentCache = null;
  liveAgentInFlight = null;
  cachedRepoPrompts.clear();
  errorStreakSinceMs = null;
}

// Returns the durable start of the current blind streak, starting (and
// persisting) it now if none exists. Supabase reports query failures as
// `{ error }` return values, NOT thrown exceptions (seventh pass — the
// previous try/catch here caught nothing), so every step checks the
// error field explicitly, with a decided, documented behavior per
// failure:
//   - READ fails: we cannot know when the real streak began, and
//     answering "now" would grant a fresh 6-hour blind window on every
//     failed read — the exact fail-open path this mechanism exists to
//     close. Return 0 (epoch): enforcement blocks immediately. If the
//     database is down, the request/health gates are degrading anyway.
//   - UPSERT fails: the streak is not durable, so the bound would be
//     per-process again — the original bug. Same hard answer: return 0.
//     Memory is deliberately NOT set on either failure path, so the next
//     check retries persistence instead of trusting a clock that never
//     landed.
async function readOrStartErrorStreak(supabase: SupabaseClient<Database>): Promise<number> {
  if (errorStreakSinceMs !== null) return errorStreakSinceMs;
  const nowMs = Date.now();
  const { data, error: readError } = await supabase
    .from("operational_state")
    .select("value")
    .eq("key", STREAK_KEY)
    .maybeSingle();
  if (readError) {
    console.warn(
      `[liveAgentConsistency] blind-streak read failed (${readError.message}) — failing closed: enforcement treats the streak as already expired`
    );
    return 0;
  }
  if (data != null) {
    // A row EXISTS: its timestamp must be a parseable PAST time (small
    // forward tolerance for cross-host clock skew). A future-dated value
    // would make now - errorSinceMs negative — an unbounded fail-open
    // window; a malformed value means the safety state is corrupt.
    // Either way the honest reading is "this streak's clock cannot be
    // trusted" — treated as already expired, never overwritten with a
    // fresh 6-hour window (eighth pass).
    const persisted = (data.value as Record<string, unknown> | undefined)?.since;
    const parsed = typeof persisted === "string" ? Date.parse(persisted) : Number.NaN;
    if (Number.isFinite(parsed) && parsed <= nowMs + 60_000) {
      errorStreakSinceMs = parsed;
      return parsed;
    }
    console.warn(
      `[liveAgentConsistency] persisted blind-streak value is corrupt or future-dated (${JSON.stringify(
        persisted
      )}) — failing closed: enforcement treats the streak as already expired`
    );
    return 0;
  }
  const { error: upsertError } = await supabase.from("operational_state").upsert({
    key: STREAK_KEY,
    value: { since: new Date(nowMs).toISOString() },
    updated_at: new Date(nowMs).toISOString(),
  });
  if (upsertError) {
    console.warn(
      `[liveAgentConsistency] blind-streak persist failed (${upsertError.message}) — the bound would be per-process only; failing closed instead`
    );
    return 0;
  }
  errorStreakSinceMs = nowMs;
  return nowMs;
}

// DELETE failing is the one tolerated bookkeeping failure: a stale
// streak row is adopted (not reset) by the next error streak, so at
// worst enforcement blocks EARLIER than 6h after a new failure — the
// safe direction. Logged so a persistently failing delete is visible.
async function clearErrorStreak(supabase: SupabaseClient<Database>): Promise<void> {
  errorStreakSinceMs = null;
  const { error } = await supabase.from("operational_state").delete().eq("key", STREAK_KEY);
  if (error) {
    console.warn(
      `[liveAgentConsistency] blind-streak clear failed (${error.message}) — stale row remains; the next error streak adopts it and blocks earlier (safe direction)`
    );
  }
}

function repoSpokenPrompt(promptFile: string): string | null {
  if (!cachedRepoPrompts.has(promptFile)) {
    try {
      cachedRepoPrompts.set(promptFile, extractSpokenPrompt(readFileSync(promptFile, "utf8")));
    } catch (err) {
      // Prompt file not present in this deployment, or its marker region
      // failed extraction — skip the content comparison (every other
      // check still runs), but say WHY: a broken repo baseline must be
      // visible, not silent (review pass 8).
      console.warn(
        `[liveAgentConsistency] repo spoken prompt unavailable (${promptFile}) — content comparison skipped: ${err instanceof Error ? err.message : String(err)}`
      );
      cachedRepoPrompts.set(promptFile, null);
    }
  }
  return cachedRepoPrompts.get(promptFile) ?? null;
}

// Stale-while-revalidate (2026-10-09, Render "HTTP health check failed
// (timed out after 5 seconds)"): once the 10-minute TTL expired, the
// NEXT caller — usually Render's health probe — awaited the full
// ElevenLabs refresh (per-fetch timeout 15s). One slow ElevenLabs moment
// was enough to blow Render's 5s health-check budget, and repeated
// failures make Render restart the instance mid-call. Now an expired
// cache is still answered immediately while ONE background refresh
// runs. Staleness is bounded: past LIVE_AGENT_MAX_STALE_MS (or with no
// verdict at all, e.g. right after a restart) gating callers await a
// fresh check exactly as before, so a dead ElevenLabs API can never
// leave an old "ok" in force indefinitely.
export const LIVE_AGENT_MAX_STALE_MS = 30 * 60_000;

function startLiveAgentRefresh(params: {
  supabase: SupabaseClient<Database>;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
}): Promise<LiveAgentConsistencyResult> {
  if (liveAgentInFlight !== null) return liveAgentInFlight;
  const startedAt = Date.now();
  liveAgentInFlight = checkLiveAgentConsistency(params)
    .then((result) => {
      liveAgentCache = { at: startedAt, result };
      return result;
    })
    .finally(() => {
      liveAgentInFlight = null;
    });
  return liveAgentInFlight;
}

function refreshInBackground(params: Parameters<typeof startLiveAgentRefresh>[0]): void {
  startLiveAgentRefresh(params).catch((err) => {
    // The previous verdict stays in place (bounded by MAX_STALE); say why.
    console.warn(
      `[liveAgentConsistency] background refresh failed: ${err instanceof Error ? err.message : String(err)}`
    );
  });
}

export async function getCachedLiveAgentConsistency(params: {
  supabase: SupabaseClient<Database>;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
}): Promise<LiveAgentConsistencyResult> {
  if (liveAgentCache !== null) {
    const age = Date.now() - liveAgentCache.at;
    if (age < LIVE_AGENT_CACHE_TTL_MS) return liveAgentCache.result;
    if (age < LIVE_AGENT_MAX_STALE_MS) {
      refreshInBackground(params);
      return liveAgentCache.result;
    }
  }
  return startLiveAgentRefresh(params);
}

// Never awaits — for /health, which must answer inside Render's 5s
// budget no matter what ElevenLabs is doing. Returns the last verdict
// (any age; an expired one starts a background refresh) or null when no
// check has completed yet in this process (one is started).
export function peekLiveAgentConsistency(params: {
  supabase: SupabaseClient<Database>;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
}): { result: LiveAgentConsistencyResult; ageMs: number } | null {
  if (liveAgentCache === null || Date.now() - liveAgentCache.at >= LIVE_AGENT_CACHE_TTL_MS) {
    refreshInBackground(params);
  }
  return liveAgentCache === null ? null : { result: liveAgentCache.result, ageMs: Date.now() - liveAgentCache.at };
}

// Exported (2026-09-09) for the daily drift-check cron
// (scripts/check-agent-drift.ts via src/lib/agentDriftAlert.ts): a fresh
// process wants a fresh verdict, never the 10-minute cache below.
//
// Verdict rules (review pass 14, 2026-09-09 — previously the loop
// RETURNED on the first unfetchable agent, discarding any other
// business's already-proven mismatch and reporting the whole check as
// a "transient error" the gate tolerates for 6h; and a 404 — a deleted
// or mistyped agent_id, which never self-heals — counted as transient):
//   - EVERY business is evaluated before a verdict is chosen.
//   - Any proven problem on any business => "mismatch" (blocks
//     immediately); fetch failures on other businesses ride along as
//     problems so nothing is hidden behind them.
//   - No proven problem but at least one fetch failure => "error"
//     (credential if any failure was 401/403, else transient) — the
//     check could not reach a verdict for everyone.
//   - A 404 on an agent is a PROBLEM, not a fetch failure.
//   - The phone number each business answers on must be assigned to
//     THAT business's agent in the ElevenLabs workspace (finding 5: a
//     dashboard reassignment to an unapproved agent copy left every
//     check green while callers were answered by the copy and their
//     webhooks dropped as "unrecognized agent").
export async function checkLiveAgentConsistency(params: {
  supabase: SupabaseClient<Database>;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
}): Promise<LiveAgentConsistencyResult> {
  const { supabase, apiKey, fetchImpl = fetch } = params;
  const errorResult = async (message: string, notConfigured: boolean): Promise<LiveAgentConsistencyResult> => ({
    status: "error",
    message,
    notConfigured,
    errorSinceMs: await readOrStartErrorStreak(supabase),
  });

  if (apiKey === null || apiKey.trim() === "") {
    return errorResult("ELEVENLABS_API_KEY is not configured — live agent state unverifiable", true);
  }

  const { data: businesses, error } = await supabase
    .from("businesses")
    .select(
      "business_id, agent_id, phone_number, approved_agent_version_id, required_automated_disclosure_phrase, greeting, calls_recorded, data_retention_days"
    )
    .not("agent_id", "is", null);
  if (error) {
    return errorResult(`businesses lookup failed: ${error.message}`, false);
  }
  if (!businesses || businesses.length === 0) {
    return errorResult("no businesses with an agent_id found — nothing is approved to answer calls", false);
  }

  const allProblems: string[] = [];
  const fetchFailures: { message: string; credential: boolean }[] = [];
  const headers = { "xi-api-key": apiKey };

  // Number -> assigned agent, from the workspace's phone-number list.
  // null map = the list could not be fetched (recorded as a failure).
  let assignedAgentByNumber: Map<string, string | null> | null = null;
  try {
    const response = await fetchImpl(`${ELEVENLABS_API_BASE}/v1/convai/phone-numbers`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const credentialFailure = response.status === 401 || response.status === 403;
      fetchFailures.push({
        message: `ElevenLabs phone-number list fetch failed: HTTP ${response.status}${credentialFailure ? " — API key revoked/expired/underprivileged (operator credential error, no grace window)" : ""} — number-to-agent binding unverifiable`,
        credential: credentialFailure,
      });
    } else {
      const body = (await response.json()) as unknown;
      const list = Array.isArray(body)
        ? body
        : Array.isArray((body as { phone_numbers?: unknown } | null)?.phone_numbers)
          ? ((body as { phone_numbers: unknown[] }).phone_numbers)
          : null;
      if (list === null) {
        fetchFailures.push({
          message: "ElevenLabs phone-number list response was not a list — number-to-agent binding unverifiable",
          credential: false,
        });
      } else {
        assignedAgentByNumber = new Map();
        for (const entry of list) {
          if (typeof entry !== "object" || entry === null) continue;
          const record = entry as Record<string, unknown>;
          const number = typeof record.phone_number === "string" ? record.phone_number : null;
          if (number === null) continue;
          const assignedAgent = record.assigned_agent;
          const assigned =
            typeof assignedAgent === "object" && assignedAgent !== null
              ? (assignedAgent as Record<string, unknown>).agent_id
              : record.agent_id;
          assignedAgentByNumber.set(number, typeof assigned === "string" ? assigned : null);
        }
      }
    }
  } catch (err) {
    fetchFailures.push({
      message: `ElevenLabs phone-number list fetch threw: ${err instanceof Error ? err.message : String(err)} — number-to-agent binding unverifiable`,
      credential: false,
    });
  }

  for (const businessRaw of businesses) {
    const business = businessRaw as unknown as {
      business_id: string;
      agent_id: string | null;
      phone_number: string | null;
      approved_agent_version_id: string | null;
      required_automated_disclosure_phrase: string | null;
      greeting: string | null;
      calls_recorded: boolean | null;
      data_retention_days: number | null;
    };
    if (business.agent_id === null) {
      // Filtered out by the query; kept for the type system.
      continue;
    }

    let agent: Record<string, unknown>;
    try {
      const response = await fetchImpl(`${ELEVENLABS_API_BASE}/v1/convai/agents/${business.agent_id}`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404) {
        allProblems.push(
          `business ${business.business_id}: agent ${business.agent_id} does not exist on ElevenLabs (HTTP 404) — deleted, or the row's agent_id is wrong; this never self-heals`
        );
        continue;
      }
      if (!response.ok) {
        const credentialFailure = response.status === 401 || response.status === 403;
        fetchFailures.push({
          message: `ElevenLabs agent fetch failed for business ${business.business_id} (${business.agent_id}): HTTP ${response.status}${credentialFailure ? " — API key revoked/expired/underprivileged (operator credential error, no grace window)" : ""}`,
          credential: credentialFailure,
        });
        continue;
      }
      agent = (await response.json()) as Record<string, unknown>;
    } catch (err) {
      fetchFailures.push({
        message: `ElevenLabs agent fetch threw for business ${business.business_id} (${business.agent_id}): ${err instanceof Error ? err.message : String(err)}`,
        credential: false,
      });
      continue;
    }

    const promptFile = AGENT_PROMPT_FILES[business.agent_id];
    if (promptFile === undefined) {
      // An unregistered agent's prompt content is UNVERIFIABLE — that is
      // a proven governance gap, not a transient error: fail as a
      // mismatch (blocks in gated environments) until the registry line
      // is added.
      allProblems.push(
        `business ${business.business_id}: agent ${business.agent_id} has no entry in AGENT_PROMPT_FILES (src/lib/liveAgentConsistency.ts) — its prompt content cannot be verified; add the repo prompt file to the registry`
      );
    }

    const problems = evaluateLiveAgent({
      agent,
      approvedVersionId: business.approved_agent_version_id,
      requiredDisclosurePhrase: business.required_automated_disclosure_phrase,
      approvedGreeting: business.greeting,
      callsRecorded: business.calls_recorded === true,
      dataRetentionDays: business.data_retention_days ?? 90,
      repoSpokenPrompt: promptFile === undefined ? null : repoSpokenPrompt(promptFile),
    });
    allProblems.push(...problems.map((problem) => `business ${business.business_id}: ${problem}`));

    const phoneNumber = typeof business.phone_number === "string" ? business.phone_number.trim() : "";
    if (phoneNumber !== "" && assignedAgentByNumber !== null) {
      const assigned = assignedAgentByNumber.get(phoneNumber);
      if (assigned === undefined) {
        allProblems.push(
          `business ${business.business_id}: phone number ${phoneNumber} is not in the ElevenLabs workspace — callers to this business's line are not reaching its approved agent`
        );
      } else if (assigned !== business.agent_id) {
        allProblems.push(
          `business ${business.business_id}: phone number ${phoneNumber} is assigned to agent ${String(assigned)}, NOT this business's approved agent ${business.agent_id} — callers are being answered by an unapproved agent`
        );
      }
    }
  }

  if (allProblems.length > 0) {
    // A proven problem IS a verdict — the blind streak is over, in
    // memory AND in the durable copy. Fetch failures are listed too so
    // an unreachable agent can never hide behind the verdict.
    await clearErrorStreak(supabase);
    return {
      status: "mismatch",
      problems: [...allProblems, ...fetchFailures.map((failure) => `check incomplete: ${failure.message}`)],
    };
  }
  if (fetchFailures.length > 0) {
    return errorResult(
      fetchFailures.map((failure) => failure.message).join("; "),
      fetchFailures.some((failure) => failure.credential)
    );
  }
  await clearErrorStreak(supabase);
  return { status: "ok" };
}
