/**
 * Per-business monthly minute usage alerts (2026-09-05).
 *
 * WHY: all tenants share one ElevenLabs workspace minute pool, and the
 * platform has a per-agent DAILY call cap but no monthly limit — so one
 * busy client could silently drain the minutes every other tenant (and
 * the demo line) depends on. This worker computes month-to-date minutes
 * per business from our own calls table (duration_seconds is recorded
 * for every call by the post-call pipeline) and texts the OPERATOR at
 * 80% and 100% of that business's businesses.monthly_minute_cap.
 *
 * Alert-only BY DESIGN (the smallest version that works for two
 * tenants): nothing here stops calls. The worst case between an alert
 * and the operator reacting is bounded by the agent's existing daily
 * call cap; the reaction itself is `npm run agent:daily-limit -- 0`.
 * The automatic cutoff is queued in ROADMAP.md for client #2.
 *
 * Months are CALENDAR MONTHS IN UTC — deliberately NOT the ElevenLabs
 * billing anniversary: the cap is OUR product's per-business monthly
 * allowance (pricing tiers), not a mirror of the platform invoice.
 *
 * Delivery model (claim vs proof — review pass 12, finding 2): a
 * usage_alerts row is the CLAIM (insert-if-absent before sending, so
 * the 2-minute cron can never text the same crossing twice), and
 * delivered_at is the PROOF, written only after the provider accepts
 * the send. An explicit send failure releases the claim for a 2-minute
 * retry; a crashed pass leaves an undelivered claim, which a later
 * pass takes over once it's older than the staleness window (an atomic
 * conditional UPDATE — concurrent passes can't both win). Residual,
 * accepted: a crash after the provider accepted but before the proof
 * was written duplicates that one text — the same at-least-once stance
 * as the notifications outbox. When usage crosses both thresholds
 * between passes, only the 100% text is sent and the 80% row is
 * claimed pre-delivered (suppressed) — a stale "80%" text arriving
 * after a "100%" one would only confuse.
 *
 * Runs from scripts/send-notifications.ts (the every-2-minutes cron):
 * that worker already resolves the Twilio SMS provider, and this check
 * needs no ElevenLabs API access — only our own database.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import { boundSmsBody, type SmsProvider } from "./notificationProviders";
import { killSwitchLabelForAgent } from "./agentLabels";

export type UsageAlertThreshold = 80 | 100;
export const USAGE_ALERT_THRESHOLDS: readonly UsageAlertThreshold[] = [80, 100];

// How old an undelivered claim must be before a pass treats it as a
// crashed predecessor and retries it. Well past any plausible send
// latency (the send itself is bounded by a 15s abort signal) but short
// enough that a crashed pass's alert still arrives within minutes.
export const STALE_CLAIM_MS_DEFAULT = 10 * 60 * 1000;

export type CappedBusiness = {
  business_id: string;
  name: string;
  monthly_minute_cap: number;
  // Which ElevenLabs agent answers this business — resolved to the
  // kill-switch label in the 100% text (review pass 14). null = no
  // agent provisioned.
  agent_id: string | null;
};

export type ThresholdState = {
  threshold: number;
  claimedAt: string;
  deliveredAt: string | null;
};

// Narrow store interface so the pass logic is testable with plain fakes
// while scripts wire the real Supabase implementation below.
export type UsageAlertStore = {
  listCappedBusinesses(): Promise<CappedBusiness[]>;
  /** Sum of calls.duration_seconds (as minutes) for the business since monthStartIso. */
  sumMonthMinutes(businessId: string, monthStartIso: string): Promise<number>;
  listThresholdStates(businessId: string, monthKey: string): Promise<ThresholdState[]>;
  /**
   * Insert-if-absent. Returns false when the row already existed.
   * alreadyDelivered=true records a deliberately-suppressed threshold
   * (never to be sent, e.g. the 80 of a both-thresholds jump) so it can
   * never be mistaken for a crashed claim.
   */
  claimThreshold(
    businessId: string,
    monthKey: string,
    threshold: UsageAlertThreshold,
    minutesUsed: number,
    alreadyDelivered: boolean
  ): Promise<boolean>;
  /** Proof of send: set delivered_at on an existing claim. */
  markDelivered(businessId: string, monthKey: string, threshold: UsageAlertThreshold): Promise<void>;
  releaseThreshold(businessId: string, monthKey: string, threshold: UsageAlertThreshold): Promise<void>;
  /**
   * Atomically adopt an undelivered claim older than staleBeforeIso by
   * refreshing its claim time. Returns true only for the single caller
   * that won the row; the condition re-evaluates under the row lock, so
   * a concurrent taker sees a fresh claim and loses.
   */
  takeOverStaleClaim(
    businessId: string,
    monthKey: string,
    threshold: UsageAlertThreshold,
    staleBeforeIso: string
  ): Promise<boolean>;
};

type Logger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

/** UTC calendar month key, e.g. "2026-09". */
export function monthKeyUtc(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/** First instant of the month a monthKeyUtc names, as an ISO string. */
export function monthStartUtcIso(monthKey: string): string {
  return `${monthKey}-01T00:00:00.000Z`;
}

/**
 * Which alert (if any) to send now. Returns the HIGHEST crossed,
 * not-yet-handled threshold plus any lower crossed thresholds to claim
 * as suppressed (see the header on why lower ones are never sent late).
 */
export function decideUsageAlert(
  usedMinutes: number,
  capMinutes: number,
  blockedThresholds: readonly number[]
): { send: UsageAlertThreshold; alsoClaim: UsageAlertThreshold[] } | null {
  if (!(capMinutes > 0)) return null;
  const percent = (usedMinutes / capMinutes) * 100;
  const crossed = USAGE_ALERT_THRESHOLDS.filter((t) => percent >= t && !blockedThresholds.includes(t));
  if (crossed.length === 0) return null;
  const send = crossed[crossed.length - 1];
  return { send, alsoClaim: crossed.filter((t) => t !== send) };
}

/** "2026-09" -> "Sep 2026" for the operator text. */
function formatMonthKey(monthKey: string): string {
  const date = new Date(monthStartUtcIso(monthKey));
  if (Number.isNaN(date.getTime())) return monthKey;
  return date.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

export function composeUsageAlertSms(args: {
  businessName: string;
  usedMinutes: number;
  capMinutes: number;
  threshold: UsageAlertThreshold;
  monthKey: string;
  // The `npm run agent:daily-limit -- 0 <label>` label for THIS
  // business's agent (src/lib/agentLabels.ts). null = unregistered:
  // the text must then say so rather than print a command whose
  // default target is the demo agent (review pass 14, finding 2).
  killSwitchLabel: string | null;
}): string {
  const used = Math.round(args.usedMinutes);
  const percent = Math.floor((args.usedMinutes / args.capMinutes) * 100);
  const lines = [
    `Chosen Calls usage alert: ${args.businessName} has used ${used} of ${args.capMinutes} included minutes (${percent}%) for ${formatMonthKey(args.monthKey)}.`,
  ];
  if (args.threshold === 100) {
    lines.push(
      args.killSwitchLabel !== null
        ? `Cap reached — the agent is STILL ANSWERING (alerts don't cut off calls). To stop it: npm run agent:daily-limit -- 0 ${args.killSwitchLabel} (restore later with -- 50 ${args.killSwitchLabel}).`
        : "Cap reached — the agent is STILL ANSWERING (alerts don't cut off calls). This business's agent has NO kill-switch label registered: add it to src/lib/agentLabels.ts, then npm run agent:daily-limit -- 0 <label>. Do NOT run the command without a label — that targets the demo agent."
    );
  } else {
    lines.push("Nothing stops at 100% — this is the heads-up so the cap never surprises you.");
  }
  // Carrier requirement (A2P 10DLC): every outbound SMS carries opt-out
  // language, operator self-texts included — same rule as the
  // notification composers.
  lines.push("Reply STOP to opt out.");
  return boundSmsBody(lines.join("\n"));
}

export function createSupabaseUsageAlertStore(client: SupabaseClient<Database>): UsageAlertStore {
  return {
    async listCappedBusinesses() {
      const { data, error } = await client
        .from("businesses")
        .select("business_id, name, monthly_minute_cap, agent_id")
        .not("monthly_minute_cap", "is", null);
      if (error) throw new Error(`usage alerts: businesses read failed: ${error.message}`);
      return (data ?? []).filter(
        (row): row is CappedBusiness => typeof row.monthly_minute_cap === "number"
      );
    },

    // Paged deliberately: PostgREST caps a select at 1000 rows, and a
    // busy month can exceed that — an unpaged read would silently
    // undercount usage, which is exactly the failure this worker exists
    // to prevent. The ORDER BY is load-bearing for the same reason
    // (review pass 12, finding 1): without it Postgres guarantees no
    // stable row order, so consecutive pages can overlap or skip rows
    // and the sum silently drifts once a month exceeds one page.
    async sumMonthMinutes(businessId, monthStartIso) {
      const pageSize = 1000;
      let totalSeconds = 0;
      for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await client
          .from("calls")
          .select("duration_seconds")
          .eq("business_id", businessId)
          .gte("start_time", monthStartIso)
          .order("call_id", { ascending: true })
          .range(offset, offset + pageSize - 1);
        if (error) throw new Error(`usage alerts: calls read failed: ${error.message}`);
        const rows = data ?? [];
        for (const row of rows) totalSeconds += row.duration_seconds ?? 0;
        if (rows.length < pageSize) break;
      }
      return totalSeconds / 60;
    },

    async listThresholdStates(businessId, monthKey) {
      const { data, error } = await client
        .from("usage_alerts")
        .select("threshold_percent, sent_at, delivered_at")
        .eq("business_id", businessId)
        .eq("month", monthKey);
      if (error) throw new Error(`usage alerts: usage_alerts read failed: ${error.message}`);
      return (data ?? []).map((row) => ({
        threshold: row.threshold_percent,
        claimedAt: row.sent_at,
        deliveredAt: row.delivered_at,
      }));
    },

    async claimThreshold(businessId, monthKey, threshold, minutesUsed, alreadyDelivered) {
      const { data, error } = await client
        .from("usage_alerts")
        .upsert(
          {
            business_id: businessId,
            month: monthKey,
            threshold_percent: threshold,
            minutes_used: minutesUsed,
            delivered_at: alreadyDelivered ? new Date().toISOString() : null,
          },
          { onConflict: "business_id,month,threshold_percent", ignoreDuplicates: true }
        )
        .select("usage_alert_id");
      if (error) throw new Error(`usage alerts: claim failed: ${error.message}`);
      return (data ?? []).length > 0;
    },

    async markDelivered(businessId, monthKey, threshold) {
      const { error } = await client
        .from("usage_alerts")
        .update({ delivered_at: new Date().toISOString() })
        .eq("business_id", businessId)
        .eq("month", monthKey)
        .eq("threshold_percent", threshold);
      if (error) throw new Error(`usage alerts: markDelivered failed: ${error.message}`);
    },

    async releaseThreshold(businessId, monthKey, threshold) {
      const { error } = await client
        .from("usage_alerts")
        .delete()
        .eq("business_id", businessId)
        .eq("month", monthKey)
        .eq("threshold_percent", threshold);
      if (error) throw new Error(`usage alerts: release failed: ${error.message}`);
    },

    // Atomicity note: a plain UPDATE with these WHERE conditions is the
    // whole locking story — Postgres re-evaluates the condition under
    // the row lock, so of two racing passes the second sees the first's
    // refreshed sent_at and matches zero rows.
    async takeOverStaleClaim(businessId, monthKey, threshold, staleBeforeIso) {
      const { data, error } = await client
        .from("usage_alerts")
        .update({ sent_at: new Date().toISOString() })
        .eq("business_id", businessId)
        .eq("month", monthKey)
        .eq("threshold_percent", threshold)
        .is("delivered_at", null)
        .lt("sent_at", staleBeforeIso)
        .select("usage_alert_id");
      if (error) throw new Error(`usage alerts: stale-claim takeover failed: ${error.message}`);
      return (data ?? []).length > 0;
    },
  };
}

export async function runUsageAlertPass(args: {
  store: UsageAlertStore;
  sms: SmsProvider;
  operatorPhone: string;
  log: Logger;
  now?: Date;
  sendTimeoutMs?: number;
  staleClaimMs?: number;
}): Promise<{ businessesChecked: number; alertsSent: number; failures: number }> {
  const now = args.now ?? new Date();
  const monthKey = monthKeyUtc(now);
  const monthStartIso = monthStartUtcIso(monthKey);
  const staleClaimMs = args.staleClaimMs ?? STALE_CLAIM_MS_DEFAULT;
  const staleCutoffMs = now.getTime() - staleClaimMs;
  const staleBeforeIso = new Date(staleCutoffMs).toISOString();
  const summary = { businessesChecked: 0, alertsSent: 0, failures: 0 };

  let businesses: CappedBusiness[];
  try {
    businesses = await args.store.listCappedBusinesses();
  } catch (err) {
    args.log.error(
      { err: err instanceof Error ? err.message : String(err) },
      "usage alert pass could not list capped businesses"
    );
    summary.failures += 1;
    return summary;
  }

  for (const business of businesses) {
    summary.businessesChecked += 1;
    // Per-business isolation: one tenant's failure must not silence the
    // alerts of the others, so everything inside is caught per business.
    try {
      const usedMinutes = await args.store.sumMonthMinutes(business.business_id, monthStartIso);
      const states = await args.store.listThresholdStates(business.business_id, monthKey);
      const delivered = states.filter((s) => s.deliveredAt !== null).map((s) => s.threshold);
      // An unparseable claimedAt counts as stale on purpose: "fresh
      // forever" would wedge that threshold; "stale" merely risks one
      // duplicate text.
      const isStale = (s: ThresholdState) => !(Date.parse(s.claimedAt) >= staleCutoffMs);
      const freshClaims = states.filter((s) => s.deliveredAt === null && !isStale(s));
      const staleClaims = states.filter((s) => s.deliveredAt === null && isStale(s));

      // Delivered rows are done; a fresh undelivered claim belongs to a
      // pass that may be sending RIGHT NOW — both block a new send.
      const blocked = [...delivered, ...freshClaims.map((s) => s.threshold)];
      const decision = decideUsageAlert(usedMinutes, business.monthly_minute_cap, blocked);

      const sends: { threshold: UsageAlertThreshold; kind: "new" | "retry" }[] = [];
      if (decision !== null) {
        for (const lower of decision.alsoClaim) {
          // Suppressed, born delivered: never sent, never retried.
          await args.store.claimThreshold(business.business_id, monthKey, lower, usedMinutes, true);
        }
        const claimed = await args.store.claimThreshold(
          business.business_id,
          monthKey,
          decision.send,
          usedMinutes,
          false
        );
        // Not claimed = the row already exists — either a concurrent
        // pass just took it (their send, not ours) or it's one of the
        // stale claims handled below via takeover.
        if (claimed) sends.push({ threshold: decision.send, kind: "new" });
      }

      // Crashed-predecessor recovery: undelivered claims past the
      // staleness window.
      const percentNow = (usedMinutes / business.monthly_minute_cap) * 100;
      for (const stale of staleClaims) {
        const threshold = stale.threshold as UsageAlertThreshold;
        if (percentNow < stale.threshold) {
          // The claim no longer reflects reality (cap raised, or the
          // month rolled data another way) — an alert now would be
          // wrong. Release so it can re-fire honestly if re-crossed.
          await args.store.releaseThreshold(business.business_id, monthKey, threshold);
          args.log.warn(
            { businessId: business.business_id, threshold: stale.threshold },
            "stale usage-alert claim released without sending — threshold no longer crossed"
          );
          continue;
        }
        const higherHandled =
          delivered.some((t) => t > stale.threshold) || sends.some((s) => s.threshold > stale.threshold);
        if (higherHandled) {
          // Same rule as alsoClaim: never send a lower alert after (or
          // alongside) a higher one — mark it suppressed instead.
          await args.store.markDelivered(business.business_id, monthKey, threshold);
          continue;
        }
        const won = await args.store.takeOverStaleClaim(
          business.business_id,
          monthKey,
          threshold,
          staleBeforeIso
        );
        if (won) sends.push({ threshold, kind: "retry" });
      }

      for (const send of sends) {
        const body = composeUsageAlertSms({
          businessName: business.name,
          usedMinutes,
          capMinutes: business.monthly_minute_cap,
          threshold: send.threshold,
          monthKey,
          killSwitchLabel: killSwitchLabelForAgent(business.agent_id),
        });
        const result = await args.sms.send({
          to: args.operatorPhone,
          body,
          idempotencyKey: `usage-alert:${business.business_id}:${monthKey}:${send.threshold}`,
          signal: AbortSignal.timeout(args.sendTimeoutMs ?? 15_000),
        });
        if (result.ok) {
          await args.store.markDelivered(business.business_id, monthKey, send.threshold);
          summary.alertsSent += 1;
          args.log.info(
            {
              businessId: business.business_id,
              threshold: send.threshold,
              kind: send.kind,
              usedMinutes: Math.round(usedMinutes),
              capMinutes: business.monthly_minute_cap,
            },
            "usage alert sent to operator"
          );
        } else {
          // Known failure: release for a 2-minute retry (the staleness
          // window is only for UNKNOWN outcomes — crashes).
          await args.store.releaseThreshold(business.business_id, monthKey, send.threshold);
          summary.failures += 1;
          args.log.error(
            { businessId: business.business_id, threshold: send.threshold, err: result.error },
            "usage alert SMS send failed — claim released for retry next pass"
          );
        }
      }
    } catch (err) {
      summary.failures += 1;
      args.log.error(
        { businessId: business.business_id, err: err instanceof Error ? err.message : String(err) },
        "usage alert check failed for this business"
      );
    }
  }

  return summary;
}
