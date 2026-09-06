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
 * Dedupe: the usage_alerts table (unique on business/month/threshold).
 * A threshold is CLAIMED with insert-if-absent before sending; a failed
 * send releases the claim so the next cron pass retries. When usage
 * crosses both thresholds between passes, only the 100% text is sent
 * and the 80% row is claimed silently — a stale "80%" text arriving
 * after a "100%" one would only confuse.
 *
 * Runs from scripts/send-notifications.ts (the every-2-minutes cron):
 * that worker already resolves the Twilio SMS provider, and this check
 * needs no ElevenLabs API access — only our own database.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import { boundSmsBody, type SmsProvider } from "./notificationProviders";

export type UsageAlertThreshold = 80 | 100;
export const USAGE_ALERT_THRESHOLDS: readonly UsageAlertThreshold[] = [80, 100];

export type CappedBusiness = {
  business_id: string;
  name: string;
  monthly_minute_cap: number;
};

// Narrow store interface so the pass logic is testable with plain fakes
// while scripts wire the real Supabase implementation below.
export type UsageAlertStore = {
  listCappedBusinesses(): Promise<CappedBusiness[]>;
  /** Sum of calls.duration_seconds (as minutes) for the business since monthStartIso. */
  sumMonthMinutes(businessId: string, monthStartIso: string): Promise<number>;
  listSentThresholds(businessId: string, monthKey: string): Promise<number[]>;
  /** Insert-if-absent. Returns false when the row already existed (someone else claimed it). */
  claimThreshold(
    businessId: string,
    monthKey: string,
    threshold: UsageAlertThreshold,
    minutesUsed: number
  ): Promise<boolean>;
  releaseThreshold(businessId: string, monthKey: string, threshold: UsageAlertThreshold): Promise<void>;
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
 * not-yet-sent threshold plus any lower crossed thresholds to claim
 * silently (see the header on why lower ones are never sent late).
 */
export function decideUsageAlert(
  usedMinutes: number,
  capMinutes: number,
  alreadySentThresholds: readonly number[]
): { send: UsageAlertThreshold; alsoClaim: UsageAlertThreshold[] } | null {
  if (!(capMinutes > 0)) return null;
  const percent = (usedMinutes / capMinutes) * 100;
  const crossed = USAGE_ALERT_THRESHOLDS.filter(
    (t) => percent >= t && !alreadySentThresholds.includes(t)
  );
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
}): string {
  const used = Math.round(args.usedMinutes);
  const percent = Math.floor((args.usedMinutes / args.capMinutes) * 100);
  const lines = [
    `Chosen Calls usage alert: ${args.businessName} has used ${used} of ${args.capMinutes} included minutes (${percent}%) for ${formatMonthKey(args.monthKey)}.`,
  ];
  if (args.threshold === 100) {
    lines.push(
      "Cap reached — the agent is STILL ANSWERING (alerts don't cut off calls). To stop it: npm run agent:daily-limit -- 0 (restore later with -- 50)."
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
        .select("business_id, name, monthly_minute_cap")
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

    async listSentThresholds(businessId, monthKey) {
      const { data, error } = await client
        .from("usage_alerts")
        .select("threshold_percent")
        .eq("business_id", businessId)
        .eq("month", monthKey);
      if (error) throw new Error(`usage alerts: usage_alerts read failed: ${error.message}`);
      return (data ?? []).map((row) => row.threshold_percent);
    },

    async claimThreshold(businessId, monthKey, threshold, minutesUsed) {
      const { data, error } = await client
        .from("usage_alerts")
        .upsert(
          {
            business_id: businessId,
            month: monthKey,
            threshold_percent: threshold,
            minutes_used: minutesUsed,
          },
          { onConflict: "business_id,month,threshold_percent", ignoreDuplicates: true }
        )
        .select("usage_alert_id");
      if (error) throw new Error(`usage alerts: claim failed: ${error.message}`);
      return (data ?? []).length > 0;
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
  };
}

export async function runUsageAlertPass(args: {
  store: UsageAlertStore;
  sms: SmsProvider;
  operatorPhone: string;
  log: Logger;
  now?: Date;
  sendTimeoutMs?: number;
}): Promise<{ businessesChecked: number; alertsSent: number; failures: number }> {
  const now = args.now ?? new Date();
  const monthKey = monthKeyUtc(now);
  const monthStartIso = monthStartUtcIso(monthKey);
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
      const alreadySent = await args.store.listSentThresholds(business.business_id, monthKey);
      const decision = decideUsageAlert(usedMinutes, business.monthly_minute_cap, alreadySent);
      if (decision === null) continue;

      for (const lower of decision.alsoClaim) {
        await args.store.claimThreshold(business.business_id, monthKey, lower, usedMinutes);
      }
      const claimed = await args.store.claimThreshold(
        business.business_id,
        monthKey,
        decision.send,
        usedMinutes
      );
      if (!claimed) continue; // a concurrent pass got there first

      const body = composeUsageAlertSms({
        businessName: business.name,
        usedMinutes,
        capMinutes: business.monthly_minute_cap,
        threshold: decision.send,
        monthKey,
      });
      const result = await args.sms.send({
        to: args.operatorPhone,
        body,
        idempotencyKey: `usage-alert:${business.business_id}:${monthKey}:${decision.send}`,
        signal: AbortSignal.timeout(args.sendTimeoutMs ?? 15_000),
      });
      if (result.ok) {
        summary.alertsSent += 1;
        args.log.info(
          {
            businessId: business.business_id,
            threshold: decision.send,
            usedMinutes: Math.round(usedMinutes),
            capMinutes: business.monthly_minute_cap,
          },
          "usage alert sent to operator"
        );
      } else {
        // Release so the next pass retries the send; the claim existed
        // only to stop DUPLICATE texts, never to swallow a failed one.
        await args.store.releaseThreshold(business.business_id, monthKey, decision.send);
        summary.failures += 1;
        args.log.error(
          { businessId: business.business_id, threshold: decision.send, err: result.error },
          "usage alert SMS send failed — claim released for retry next pass"
        );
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
