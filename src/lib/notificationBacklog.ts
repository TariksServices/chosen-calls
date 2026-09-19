/**
 * Notification backlog check (review pass 19, 2026-09-19, finding 5).
 *
 * A dead SMS channel (rotated credentials the cron never got, a wrong
 * Account SID) or an unsigned business left every lead text cycling
 * claim -> release forever while the cron exited 0 and nothing watched
 * the queue's age. This is the watcher: any pending notification that
 * is DUE (not parked by a provider Retry-After) and older than
 * BACKLOG_OVERDUE_MINUTES means the sender is not delivering, whatever
 * the reason. Reported on /health, folded into the daily drift alert,
 * and the notifications cron marks its run failed on it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";

export const BACKLOG_OVERDUE_MINUTES = 30;

export type NotificationBacklogResult = { problems: string[]; overdue: number; oldestAgeMinutes: number | null } | { error: string };

export async function checkNotificationBacklog(
  supabase: SupabaseClient<Database>,
  now: Date = new Date()
): Promise<NotificationBacklogResult> {
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() - BACKLOG_OVERDUE_MINUTES * 60_000).toISOString();
  const { data, error } = await supabase
    .from("notifications")
    .select("notification_id, type, created_at")
    .eq("delivery_status", "pending")
    .lt("created_at", cutoffIso)
    .or(`next_attempt_at.is.null,next_attempt_at.lte.${nowIso}`)
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) return { error: `notification backlog check failed: ${error.message}` };
  const rows = data ?? [];
  if (rows.length === 0) return { problems: [], overdue: 0, oldestAgeMinutes: null };
  const oldestAgeMinutes = Math.floor((now.getTime() - Date.parse(rows[0].created_at)) / 60_000);
  const byType = new Map<string, number>();
  for (const row of rows) byType.set(row.type, (byType.get(row.type) ?? 0) + 1);
  const breakdown = [...byType.entries()].map(([type, count]) => `${count} ${type}`).join(", ");
  return {
    problems: [
      `notification backlog: ${rows.length}${rows.length === 200 ? "+" : ""} lead notification(s) (${breakdown}) pending and due for over ${BACKLOG_OVERDUE_MINUTES} minutes (oldest ${oldestAgeMinutes} min) — the sender is not delivering: dead SMS channel, unsigned business, or the notifications cron is down`,
    ],
    overdue: rows.length,
    oldestAgeMinutes,
  };
}
