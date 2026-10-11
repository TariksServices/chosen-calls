/**
 * Daily agent drift-check alert (approved 2026-09-08, built 2026-09-09).
 *
 * WHY: on 2026-09-07 a lingering "Publish" button in the ElevenLabs
 * dashboard published someone's staged UI edits (a Gemini-first backup
 * LLM override) onto Sabrina's live agent. Nothing texted anyone; it was
 * caught only because verify:agent happened to run the next day. The
 * runtime gate (src/lib/liveAgentConsistency.ts) already REFUSES to
 * process calls under a proven drift — correct, but silent: /health
 * goes red and webhook events pile up rejected until a human notices.
 * This worker makes drift loud: it runs the same multi-business check
 * the gate uses and texts the operator the per-business problem list.
 *
 * What triggers a text: any verdict that is not "ok" — a proven
 * mismatch (version, prompt content, disclosure greeting, recording or
 * retention state) OR an error (the check could not run: bad API key,
 * ElevenLabs unreachable, no businesses). "Can't verify" is alerted on
 * deliberately: a drift check that fails silently is the exact gap this
 * closes.
 *
 * Dedupe (ROADMAP: "don't re-text the identical problem list more than
 * once per day"): the last alert's fingerprint (sha256 over the SORTED
 * problem list, or the error message) and send time live in
 * operational_state under LAST_ALERT_KEY. The same fingerprint within
 * REPEAT_WINDOW_MS is logged, not re-sent; a DIFFERENT problem list is
 * always sent immediately (new drift on top of old drift is new
 * information). A store read failure fails TOWARD alerting — an alert
 * system that goes quiet when its own bookkeeping breaks has failed at
 * its one job; the residual is a possible duplicate text.
 *
 * Proof-after-send: the operational_state row is written only after the
 * provider accepts the message, so a failed send retries on the next
 * run instead of being "remembered" as delivered. Same at-least-once
 * stance as the notifications outbox and usage alerts.
 *
 * Runs from scripts/check-agent-drift.ts (its own daily Render cron,
 * render.yaml). Independent of config.ts's readiness gate on purpose:
 * this worker reads no caller PII and sends only to the operator, and
 * it must keep running precisely when the gates are failing.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import type { LiveAgentConsistencyResult } from "./liveAgentConsistency";
import { boundSmsBody, SMS_OPT_OUT_LINE, type SmsProvider } from "./notificationProviders";
import { SIGNED_BUSINESS_SELECT, verifyBusinessSignature, type SignedBusinessRow } from "./approvedConfigSignature";

export const LAST_ALERT_KEY = "agent_drift_alert_last";
// 20h, deliberately SHORTER than the 24h cron interval (review pass 14):
// an exactly-24h window plus a few seconds of container-start jitter
// (run D at 12:30:05, run D+1 at 12:30:01) meant the daily reminder for
// a still-unfixed drift was silently skipped every other day.
export const REPEAT_WINDOW_MS = 20 * 60 * 60 * 1000;

export type DriftAlertRecord = { fingerprint: string; sentAt: string };

export type DriftAlertStore = {
  // null = no prior alert recorded. Throws on a read failure — the pass
  // catches it and treats it as "unknown", which alerts.
  readLastAlert: () => Promise<DriftAlertRecord | null>;
  writeLastAlert: (record: DriftAlertRecord) => Promise<void>;
};

export type DriftAlertLog = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type DriftCheckPassResult =
  | { verdict: "ok" }
  | { verdict: "drift"; fingerprint: string; alert: "sent" | "suppressed_repeat" | "send_failed" | "no_channel" };

// Stable identity of a verdict: the same problems in any order (or the
// same error message) fingerprint identically, so a re-run that lists
// them differently never counts as "new drift".
export function driftFingerprint(result: Exclude<LiveAgentConsistencyResult, { status: "ok" }>): string {
  const material =
    result.status === "mismatch"
      ? ["mismatch", ...[...result.problems].sort()].join("\n")
      : ["error", result.message].join("\n");
  return createHash("sha256").update(material).digest("hex");
}

// Problem strings from the shared check are prefixed "business <uuid>:";
// the operator reads names, not UUIDs. Unknown ids stay as-is.
function nameProblems(problems: string[], businessNames: ReadonlyMap<string, string>): string[] {
  return problems.map((problem) => {
    const match = /^business ([0-9a-f-]{36}): (.*)$/s.exec(problem);
    if (!match) return problem;
    const name = businessNames.get(match[1]);
    return name === undefined ? problem : `${name}: ${match[2]}`;
  });
}

const OPERATIONAL_PROBLEM_PREFIXES = ["Twilio balance", "Twilio account", "notification backlog:"];
export function isOperationalProblem(problem: string): boolean {
  return OPERATIONAL_PROBLEM_PREFIXES.some((prefix) => problem.startsWith(prefix));
}

export function composeDriftAlertSms(args: {
  result: Exclude<LiveAgentConsistencyResult, { status: "ok" }>;
  businessNames: ReadonlyMap<string, string>;
  now: Date;
}): string {
  const { result, businessNames, now } = args;
  const stamp = now.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const lines: string[] = [];
  // Operational problems (Twilio balance/suspension, lead-text backlog)
  // are not agent drift: when they are ALL there is, say so plainly
  // instead of claiming the ElevenLabs config is wrong (2026-10-11).
  if (result.status === "mismatch" && result.problems.every(isOperationalProblem)) {
    lines.push(`Chosen Calls ALERT (${stamp})`);
    lines.push("Action needed:");
    for (const problem of result.problems) lines.push(`- ${problem}`);
    lines.push(SMS_OPT_OUT_LINE);
    return boundSmsBody(lines.join("\n"));
  }
  if (result.status === "mismatch") {
    lines.push(`Chosen Calls DRIFT ALERT (${stamp})`);
    lines.push(
      "Live ElevenLabs agent config does NOT match the approved state. The request gate is refusing call post-processing until this is fixed."
    );
    for (const problem of nameProblems(result.problems, businessNames)) lines.push(`- ${problem}`);
    lines.push("Fix: npm run verify:agent, review the diff, re-arm only approved config. Never click Publish in the ElevenLabs dashboard.");
    lines.push(SMS_OPT_OUT_LINE);
  } else {
    lines.push(`Chosen Calls DRIFT CHECK FAILED (${stamp})`);
    lines.push(
      result.notConfigured
        ? "The live-agent check cannot run: operator credential problem (ELEVENLABS_API_KEY missing/revoked). Gated processing blocks immediately on this."
        : "The live-agent check could not reach a verdict (transient: ElevenLabs/API/database). Gated processing blocks after the 6h grace window if this persists."
    );
    lines.push(`- ${result.message}`);
    lines.push("Fix: check /health and Render logs; npm run verify:agent once the cause is cleared.");
    lines.push(SMS_OPT_OUT_LINE);
  }
  return boundSmsBody(lines.join("\n"));
}

// Approved-config signature census (review pass 16, #4): an unsigned or
// tampered business is fail-closed at every use site — correctly — but
// silently: /health stays 200 and this cron used to look only at the
// live agent. Returns one problem string per business whose signature
// does not verify, in the same "business <uuid>: …" shape the live
// check uses, so names substitute and the fingerprint dedupes.
export async function checkApprovedConfigSignatures(
  supabase: SupabaseClient<Database>,
  hmacKey: string
): Promise<{ problems: string[] } | { error: string }> {
  const { data, error } = await supabase.from("businesses").select(SIGNED_BUSINESS_SELECT);
  if (error) return { error: `businesses signature census failed: ${error.message}` };
  const problems: string[] = [];
  for (const raw of data ?? []) {
    const row = raw as unknown as SignedBusinessRow & { approved_config_signature: string | null };
    const verdict = verifyBusinessSignature(row, hmacKey);
    if (!verdict.ok) {
      problems.push(
        `business ${row.business_id}: approved-config signature is ${verdict.reason} — every webhook, text and reconcile pass for this business is refused until \`npm run approve:business -- ${row.business_id}\` is run`
      );
    }
  }
  return { problems };
}

// Fold the signature census into the live-agent verdict: any signature
// problem is a proven mismatch (never downgraded by a live-check error,
// which rides along as "check incomplete"); a census that could not run
// is an error only when the live check was otherwise ok.
export function mergeSignatureCensus(
  live: LiveAgentConsistencyResult,
  census: { problems: string[] } | { error: string }
): LiveAgentConsistencyResult {
  if ("error" in census) {
    if (live.status === "ok") return { status: "error", message: census.error, notConfigured: false, errorSinceMs: Date.now() };
    if (live.status === "mismatch") return { status: "mismatch", problems: [...live.problems, `check incomplete: ${census.error}`] };
    return { ...live, message: `${live.message}; ${census.error}` };
  }
  if (census.problems.length === 0) return live;
  if (live.status === "mismatch") return { status: "mismatch", problems: [...live.problems, ...census.problems] };
  if (live.status === "error") return { status: "mismatch", problems: [...census.problems, `check incomplete: ${live.message}`] };
  return { status: "mismatch", problems: census.problems };
}

export function createSupabaseDriftAlertStore(client: SupabaseClient<Database>): DriftAlertStore {
  return {
    async readLastAlert() {
      const { data, error } = await client
        .from("operational_state")
        .select("value")
        .eq("key", LAST_ALERT_KEY)
        .maybeSingle();
      if (error) throw new Error(`operational_state read failed: ${error.message}`);
      if (data == null) return null;
      const value = data.value as Record<string, unknown> | null;
      const fingerprint = value?.fingerprint;
      const sentAt = value?.sentAt;
      if (typeof fingerprint !== "string" || typeof sentAt !== "string") {
        throw new Error("operational_state row for the last drift alert is malformed");
      }
      return { fingerprint, sentAt };
    },
    async writeLastAlert(record) {
      const { error } = await client.from("operational_state").upsert({
        key: LAST_ALERT_KEY,
        value: { fingerprint: record.fingerprint, sentAt: record.sentAt },
        updated_at: record.sentAt,
      });
      if (error) throw new Error(`operational_state write failed: ${error.message}`);
    },
  };
}

export async function runDriftCheckPass(args: {
  check: () => Promise<LiveAgentConsistencyResult>;
  store: DriftAlertStore;
  // null = no alert channel configured; the check still runs and the
  // verdict is still returned (and logged loudly), it just cannot text.
  sms: SmsProvider | null;
  operatorPhone: string | null;
  businessNames: ReadonlyMap<string, string>;
  log: DriftAlertLog;
  now?: Date;
  repeatWindowMs?: number;
}): Promise<DriftCheckPassResult> {
  const { check, store, sms, operatorPhone, businessNames, log } = args;
  const now = args.now ?? new Date();
  const repeatWindowMs = args.repeatWindowMs ?? REPEAT_WINDOW_MS;

  const result = await check();
  if (result.status === "ok") {
    log.info({}, "agent drift check: every live agent matches its approved state");
    return { verdict: "ok" };
  }

  const fingerprint = driftFingerprint(result);
  // Everything the operator needs is also in the logs — the text is
  // the wake-up, Render's log is the record.
  if (result.status === "mismatch") {
    log.error({ fingerprint, problems: result.problems }, "agent drift check: LIVE AGENT CONFIG DOES NOT MATCH APPROVED STATE");
  } else {
    log.error(
      { fingerprint, notConfigured: result.notConfigured, message: result.message },
      "agent drift check: could not reach a verdict"
    );
  }

  if (sms === null || operatorPhone === null) {
    log.error({}, "agent drift alert NOT sent — no SMS channel (needs NOTIFICATION_SMS_PROVIDER=twilio and a valid OPERATOR_ALERT_PHONE)");
    return { verdict: "drift", fingerprint, alert: "no_channel" };
  }

  let last: DriftAlertRecord | null = null;
  try {
    last = await store.readLastAlert();
  } catch (err) {
    // Unknown history → alert. Quiet-on-bookkeeping-failure is the one
    // failure mode an alert system may not have.
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "could not read the last drift alert — sending regardless (possible duplicate text)"
    );
  }
  if (last !== null && last.fingerprint === fingerprint) {
    const sentAtMs = Date.parse(last.sentAt);
    const sinceLastMs = now.getTime() - sentAtMs;
    // A negative age (future-dated proof: clock skew, corrupt row) must
    // never suppress — that would be an unbounded quiet window.
    if (Number.isFinite(sentAtMs) && sinceLastMs >= 0 && sinceLastMs < repeatWindowMs) {
      log.warn({ fingerprint, lastSentAt: last.sentAt }, "agent drift alert suppressed — identical problem list already texted within the repeat window");
      return { verdict: "drift", fingerprint, alert: "suppressed_repeat" };
    }
  }

  const body = composeDriftAlertSms({ result, businessNames, now });
  const dayKey = now.toISOString().slice(0, 10);
  const send = await sms.send({
    to: operatorPhone,
    body,
    idempotencyKey: `agent-drift:${fingerprint}:${dayKey}`,
    signal: AbortSignal.timeout(15_000),
  });
  if (!send.ok) {
    log.error({ err: send.error, retryable: send.retryable }, "agent drift alert send FAILED — next run retries");
    return { verdict: "drift", fingerprint, alert: "send_failed" };
  }
  try {
    await store.writeLastAlert({ fingerprint, sentAt: now.toISOString() });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "drift alert sent but the proof write failed — the next run may text the same problems again"
    );
  }
  log.info({ fingerprint, providerMessageId: send.providerMessageId }, "agent drift alert texted to the operator");
  return { verdict: "drift", fingerprint, alert: "sent" };
}

// Client-role exposure census (review pass 17, #8): what anon and
// authenticated can touch, compared against the allowlist below. This
// project's database defaults hand dashboard roles privileges on every
// new table and function unless the migration remembers the revoke —
// the receipt function shipped that way. A slip now shows up in the
// daily text instead of at the next audit.
export const EXPECTED_CLIENT_ROLE_EXPOSURE: ReadonlySet<string> = new Set([
  "table_grant|business_members|authenticated:SELECT",
  "table_grant|businesses|authenticated:SELECT",
  "table_grant|calls|authenticated:SELECT",
  "table_grant|leads|authenticated:SELECT",
  "table_grant|notifications|authenticated:SELECT",
  "table_grant|callers|authenticated:SELECT",
  "table_grant|call_seen_marks|authenticated:SELECT",
  "table_grant|call_seen_marks|authenticated:INSERT",
  "function_exec|private.get_my_business_ids()|authenticated",
  // 2FA requirement lookup for the signed-in user's own session
  // (20260921110000): returns a membership count and the caller's `aal`.
  "function_exec|public.my_mfa_requirement()|authenticated",
  // Immutable string helper used inside trigger messages; no table access.
  "function_exec|public.redact_last_2(value text)|anon",
  "function_exec|public.redact_last_2(value text)|authenticated",
]);

export async function checkClientRoleExposure(
  supabase: SupabaseClient<Database>
): Promise<{ problems: string[] } | { error: string }> {
  const { data, error } = await supabase.rpc("client_role_exposure", {});
  if (error) return { error: `client-role exposure census failed: ${error.message}` };
  const problems: string[] = [];
  for (const row of data ?? []) {
    const key = `${row.kind}|${row.object_name}|${row.detail}`;
    if (EXPECTED_CLIENT_ROLE_EXPOSURE.has(key)) continue;
    problems.push(
      row.kind === "rls_disabled"
        ? `database exposure: table ${row.object_name} has row-level security DISABLED`
        : row.kind === "table_grant"
          ? `database exposure: table ${row.object_name} grants ${row.detail} to a dashboard role — not in the allowlist`
          : `database exposure: function ${row.object_name} is executable by ${row.detail} — not in the allowlist`
    );
  }
  return { problems };
}
