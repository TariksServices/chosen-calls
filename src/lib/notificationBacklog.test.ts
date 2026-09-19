import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import { checkNotificationBacklog, BACKLOG_OVERDUE_MINUTES } from "./notificationBacklog";

const NOW = new Date("2026-09-19T15:00:00.000Z");

function fake(rows: { notification_id: string; type: string; created_at: string }[], error: string | null = null) {
  const filters: Record<string, unknown>[] = [];
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "lt", "or", "order"]) chain[m] = (...args: unknown[]) => { filters.push({ [m]: args }); return chain; };
  chain.limit = async () => (error ? { data: null, error: { message: error } } : { data: rows, error: null });
  return { supabase: { from: () => chain } as unknown as SupabaseClient<Database>, filters };
}

describe("checkNotificationBacklog (review pass 19, #5)", () => {
  it("reports no problem when nothing is overdue", async () => {
    const { supabase, filters } = fake([]);
    const result = await checkNotificationBacklog(supabase, NOW);
    expect(result).toEqual({ problems: [], overdue: 0, oldestAgeMinutes: null });
    // Only pending rows older than the threshold that are DUE (not parked).
    expect(JSON.stringify(filters)).toContain(`"lt":["created_at","${new Date(NOW.getTime() - BACKLOG_OVERDUE_MINUTES * 60_000).toISOString()}"]`);
    expect(JSON.stringify(filters)).toContain(`next_attempt_at.lte.${NOW.toISOString()}`);
  });
  it("names the count, the breakdown by channel and the oldest age", async () => {
    const { supabase } = fake([
      { notification_id: "n1", type: "sms", created_at: "2026-09-19T13:00:00.000Z" },
      { notification_id: "n2", type: "sms", created_at: "2026-09-19T14:00:00.000Z" },
      { notification_id: "n3", type: "email", created_at: "2026-09-19T14:20:00.000Z" },
    ]);
    const result = await checkNotificationBacklog(supabase, NOW);
    expect(result).toMatchObject({ overdue: 3, oldestAgeMinutes: 120 });
    expect("problems" in result && result.problems[0]).toContain("3 lead notification(s) (2 sms, 1 email)");
    expect("problems" in result && result.problems[0]).toContain("oldest 120 min");
  });
  it("surfaces a read failure as an error, never as 'no backlog'", async () => {
    const { supabase } = fake([], "connection refused");
    expect(await checkNotificationBacklog(supabase, NOW)).toEqual({ error: "notification backlog check failed: connection refused" });
  });
});
