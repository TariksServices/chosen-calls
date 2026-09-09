import { describe, it, expect } from "vitest";
import {
  composeUsageAlertSms,
  decideUsageAlert,
  monthKeyUtc,
  monthStartUtcIso,
  runUsageAlertPass,
  type CappedBusiness,
  type ThresholdState,
  type UsageAlertStore,
  type UsageAlertThreshold,
} from "./usageAlerts";
import type { SmsProvider } from "./notificationProviders";

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const NOW = new Date("2026-09-06T12:00:00.000Z");
const FRESH = "2026-09-06T11:55:00.000Z"; // 5 min old — inside the 10-min window
const STALE = "2026-09-06T11:30:00.000Z"; // 30 min old — a crashed pass's claim

describe("monthKeyUtc / monthStartUtcIso", () => {
  it("keys by the UTC month, not the local one", () => {
    // 2026-09-30T23:30 Eastern is already 2026-10-01T03:30 UTC.
    expect(monthKeyUtc(new Date("2026-10-01T03:30:00.000Z"))).toBe("2026-10");
    expect(monthKeyUtc(new Date("2026-09-05T12:00:00.000Z"))).toBe("2026-09");
  });

  it("pads single-digit months and round-trips to the month start", () => {
    expect(monthKeyUtc(new Date("2026-01-15T00:00:00.000Z"))).toBe("2026-01");
    expect(monthStartUtcIso("2026-01")).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("decideUsageAlert", () => {
  it("stays silent below 80%", () => {
    expect(decideUsageAlert(79.9, 100, [])).toBeNull();
  });

  it("fires 80 exactly at the boundary", () => {
    expect(decideUsageAlert(80, 100, [])).toEqual({ send: 80, alsoClaim: [] });
  });

  it("does not re-fire a blocked threshold", () => {
    expect(decideUsageAlert(95, 100, [80])).toBeNull();
  });

  it("fires 100 after 80 was handled, without re-claiming 80", () => {
    expect(decideUsageAlert(101, 100, [80])).toEqual({ send: 100, alsoClaim: [] });
  });

  it("crossing both thresholds in one jump sends only 100 and claims 80 silently", () => {
    expect(decideUsageAlert(120, 100, [])).toEqual({ send: 100, alsoClaim: [80] });
  });

  it("is silent when everything is blocked, and for a nonsense cap", () => {
    expect(decideUsageAlert(500, 100, [80, 100])).toBeNull();
    expect(decideUsageAlert(50, 0, [])).toBeNull();
  });
});

describe("composeUsageAlertSms", () => {
  it("80% text names the business, the numbers, and says nothing stops", () => {
    const body = composeUsageAlertSms({
      businessName: "Harborview Realty (demo)",
      usedMinutes: 82.4,
      capMinutes: 100,
      threshold: 80,
      monthKey: "2026-09",
      killSwitchLabel: "demo",
    });
    expect(body).toContain("Harborview Realty (demo) has used 82 of 100 included minutes (82%) for Sep 2026");
    expect(body).toContain("Nothing stops at 100%");
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });

  it("100% text carries the kill-switch command FOR THIS BUSINESS'S AGENT (review pass 14: a label-less command targets the demo agent)", () => {
    const body = composeUsageAlertSms({
      businessName: "Sabrina Realty",
      usedMinutes: 104,
      capMinutes: 100,
      threshold: 100,
      monthKey: "2026-09",
      killSwitchLabel: "sabrina",
    });
    expect(body).toContain("Cap reached");
    expect(body).toContain("npm run agent:daily-limit -- 0 sabrina");
    expect(body).toContain("-- 50 sabrina");
    expect(body).not.toMatch(/-- 0(?! sabrina)/);
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });

  it("100% text for an unregistered agent refuses to print a label-less command", () => {
    const body = composeUsageAlertSms({
      businessName: "New Client",
      usedMinutes: 104,
      capMinutes: 100,
      threshold: 100,
      monthKey: "2026-09",
      killSwitchLabel: null,
    });
    expect(body).toContain("NO kill-switch label registered");
    expect(body).toContain("src/lib/agentLabels.ts");
    expect(body).not.toContain("-- 0 (");
    expect(body).toContain("Do NOT run the command without a label");
  });

  it("floors the percent so 79.6% can never print as 80%", () => {
    const body = composeUsageAlertSms({
      businessName: "X",
      usedMinutes: 79.6,
      capMinutes: 100,
      threshold: 80,
      monthKey: "2026-09",
      killSwitchLabel: null,
    });
    expect(body).toContain("(79%)");
  });
});

// --- runUsageAlertPass, with plain in-memory fakes ---

type FakeRow = { threshold: number; claimedAt: string; deliveredAt: string | null };

function makeStore(overrides: {
  businesses?: CappedBusiness[];
  minutes?: Record<string, number>;
  rows?: Record<string, FakeRow[]>;
}): UsageAlertStore & {
  rows: Map<string, FakeRow>;
  claims: string[];
  releases: string[];
  deliveredMarks: string[];
  takeovers: string[];
} {
  const rows = new Map<string, FakeRow>();
  for (const [bizId, list] of Object.entries(overrides.rows ?? {})) {
    for (const r of list) rows.set(`${bizId}:${r.threshold}`, { ...r });
  }
  const state = {
    rows,
    claims: [] as string[],
    releases: [] as string[],
    deliveredMarks: [] as string[],
    takeovers: [] as string[],
    async listCappedBusinesses() {
      return overrides.businesses ?? [];
    },
    async sumMonthMinutes(businessId: string) {
      return overrides.minutes?.[businessId] ?? 0;
    },
    async listThresholdStates(businessId: string): Promise<ThresholdState[]> {
      return [...rows.entries()]
        .filter(([k]) => k.startsWith(`${businessId}:`))
        .map(([, r]) => ({ threshold: r.threshold, claimedAt: r.claimedAt, deliveredAt: r.deliveredAt }));
    },
    async claimThreshold(
      businessId: string,
      _month: string,
      threshold: UsageAlertThreshold,
      _minutes: number,
      alreadyDelivered: boolean
    ) {
      const key = `${businessId}:${threshold}`;
      if (rows.has(key)) return false;
      rows.set(key, {
        threshold,
        claimedAt: NOW.toISOString(),
        deliveredAt: alreadyDelivered ? NOW.toISOString() : null,
      });
      state.claims.push(`${key}${alreadyDelivered ? ":suppressed" : ""}`);
      return true;
    },
    async markDelivered(businessId: string, _month: string, threshold: UsageAlertThreshold) {
      const key = `${businessId}:${threshold}`;
      const row = rows.get(key);
      if (row) row.deliveredAt = NOW.toISOString();
      state.deliveredMarks.push(key);
    },
    async releaseThreshold(businessId: string, _month: string, threshold: UsageAlertThreshold) {
      const key = `${businessId}:${threshold}`;
      rows.delete(key);
      state.releases.push(key);
    },
    async takeOverStaleClaim(
      businessId: string,
      _month: string,
      threshold: UsageAlertThreshold,
      staleBeforeIso: string
    ) {
      const key = `${businessId}:${threshold}`;
      const row = rows.get(key);
      if (!row || row.deliveredAt !== null || !(row.claimedAt < staleBeforeIso)) return false;
      row.claimedAt = NOW.toISOString();
      state.takeovers.push(key);
      return true;
    },
  };
  return state;
}

function makeSms(outcome: "ok" | "fail"): SmsProvider & { sent: { to: string; body: string; idempotencyKey: string }[] } {
  const sent: { to: string; body: string; idempotencyKey: string }[] = [];
  return {
    name: "fake",
    sent,
    async send(args) {
      sent.push({ to: args.to, body: args.body, idempotencyKey: args.idempotencyKey });
      if (outcome === "fail") return { ok: false, error: "boom", retryable: true };
      return { ok: true, providerMessageId: "SM123" };
    },
  };
}

const demoBusiness: CappedBusiness = {
  business_id: "biz-demo",
  name: "Harborview Realty (demo)",
  monthly_minute_cap: 100,
  agent_id: "agent_3301kzecrhn3ea4rvtc06p89z10m",
};

const passArgs = { operatorPhone: "+15551230000", log: silentLog, now: NOW };

describe("runUsageAlertPass", () => {
  it("sends the 80% alert and marks the claim delivered", async () => {
    const store = makeStore({ businesses: [demoBusiness], minutes: { "biz-demo": 85 } });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result).toEqual({ businessesChecked: 1, alertsSent: 1, failures: 0 });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].idempotencyKey).toBe("usage-alert:biz-demo:2026-09:80");
    expect(store.deliveredMarks).toEqual(["biz-demo:80"]);
    expect(store.rows.get("biz-demo:80")?.deliveredAt).not.toBeNull();
  });

  it("a delivered row blocks any re-send", async () => {
    const store = makeStore({
      businesses: [demoBusiness],
      minutes: { "biz-demo": 85 },
      rows: { "biz-demo": [{ threshold: 80, claimedAt: STALE, deliveredAt: STALE }] },
    });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result.alertsSent).toBe(0);
    expect(sms.sent).toHaveLength(0);
  });

  it("a jump past both thresholds sends ONE text and claims 80 born-delivered so it is never retried", async () => {
    const store = makeStore({ businesses: [demoBusiness], minutes: { "biz-demo": 130 } });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result.alertsSent).toBe(1);
    expect(sms.sent[0].body).toContain("Cap reached");
    expect(store.claims).toContain("biz-demo:80:suppressed");
    expect(store.rows.get("biz-demo:80")?.deliveredAt).not.toBeNull();
  });

  it("a failed send releases the claim so the next pass retries in 2 minutes", async () => {
    const store = makeStore({ businesses: [demoBusiness], minutes: { "biz-demo": 85 } });
    const failing = makeSms("fail");
    const first = await runUsageAlertPass({ store, sms: failing, ...passArgs });
    expect(first).toEqual({ businessesChecked: 1, alertsSent: 0, failures: 1 });
    expect(store.releases).toEqual(["biz-demo:80"]);

    const working = makeSms("ok");
    const second = await runUsageAlertPass({ store, sms: working, ...passArgs });
    expect(second.alertsSent).toBe(1);
  });

  it("CRASH RECOVERY: a stale undelivered claim is taken over, re-sent, and marked delivered", async () => {
    const store = makeStore({
      businesses: [demoBusiness],
      minutes: { "biz-demo": 85 },
      rows: { "biz-demo": [{ threshold: 80, claimedAt: STALE, deliveredAt: null }] },
    });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result.alertsSent).toBe(1);
    expect(store.takeovers).toEqual(["biz-demo:80"]);
    expect(sms.sent[0].idempotencyKey).toBe("usage-alert:biz-demo:2026-09:80");
    expect(store.rows.get("biz-demo:80")?.deliveredAt).not.toBeNull();
  });

  it("a FRESH undelivered claim is left alone — a live pass may be mid-send", async () => {
    const store = makeStore({
      businesses: [demoBusiness],
      minutes: { "biz-demo": 85 },
      rows: { "biz-demo": [{ threshold: 80, claimedAt: FRESH, deliveredAt: null }] },
    });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result.alertsSent).toBe(0);
    expect(sms.sent).toHaveLength(0);
    expect(store.takeovers).toHaveLength(0);
  });

  it("a stale claim whose threshold is no longer crossed (cap raised) is released, not sent", async () => {
    const raisedCap: CappedBusiness = { ...demoBusiness, monthly_minute_cap: 500 };
    const store = makeStore({
      businesses: [raisedCap],
      minutes: { "biz-demo": 85 }, // 17% of the new cap
      rows: { "biz-demo": [{ threshold: 80, claimedAt: STALE, deliveredAt: null }] },
    });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result.alertsSent).toBe(0);
    expect(sms.sent).toHaveLength(0);
    expect(store.releases).toEqual(["biz-demo:80"]);
  });

  it("a stale 80 claim under an already-delivered 100 is suppressed, never sent late", async () => {
    const store = makeStore({
      businesses: [demoBusiness],
      minutes: { "biz-demo": 130 },
      rows: {
        "biz-demo": [
          { threshold: 80, claimedAt: STALE, deliveredAt: null },
          { threshold: 100, claimedAt: STALE, deliveredAt: STALE },
        ],
      },
    });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result.alertsSent).toBe(0);
    expect(sms.sent).toHaveLength(0);
    expect(store.deliveredMarks).toEqual(["biz-demo:80"]);
  });

  it("one business erroring does not block the others", async () => {
    const broken: CappedBusiness = { business_id: "biz-broken", name: "Broken", monthly_minute_cap: 100, agent_id: null };
    const store = makeStore({
      businesses: [broken, demoBusiness],
      minutes: { "biz-demo": 90 },
    });
    store.sumMonthMinutes = async (businessId: string) => {
      if (businessId === "biz-broken") throw new Error("db exploded");
      return 90;
    };
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, ...passArgs });
    expect(result).toEqual({ businessesChecked: 2, alertsSent: 1, failures: 1 });
  });
});
