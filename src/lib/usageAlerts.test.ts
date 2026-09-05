import { describe, it, expect } from "vitest";
import {
  composeUsageAlertSms,
  decideUsageAlert,
  monthKeyUtc,
  monthStartUtcIso,
  runUsageAlertPass,
  type CappedBusiness,
  type UsageAlertStore,
  type UsageAlertThreshold,
} from "./usageAlerts";
import type { SmsProvider } from "./notificationProviders";

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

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

  it("does not re-fire an already-sent threshold", () => {
    expect(decideUsageAlert(95, 100, [80])).toBeNull();
  });

  it("fires 100 after 80 was sent, without re-claiming 80", () => {
    expect(decideUsageAlert(101, 100, [80])).toEqual({ send: 100, alsoClaim: [] });
  });

  it("crossing both thresholds in one jump sends only 100 and claims 80 silently", () => {
    expect(decideUsageAlert(120, 100, [])).toEqual({ send: 100, alsoClaim: [80] });
  });

  it("is silent when everything already sent, and for a nonsense cap", () => {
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
    });
    expect(body).toContain("Harborview Realty (demo) has used 82 of 100 included minutes (82%) for Sep 2026");
    expect(body).toContain("Nothing stops at 100%");
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });

  it("100% text carries the kill-switch command", () => {
    const body = composeUsageAlertSms({
      businessName: "Sabrina Realty",
      usedMinutes: 104,
      capMinutes: 100,
      threshold: 100,
      monthKey: "2026-09",
    });
    expect(body).toContain("Cap reached");
    expect(body).toContain("npm run agent:daily-limit -- 0");
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });

  it("floors the percent so 79.6% can never print as 80%", () => {
    const body = composeUsageAlertSms({
      businessName: "X",
      usedMinutes: 79.6,
      capMinutes: 100,
      threshold: 80,
      monthKey: "2026-09",
    });
    expect(body).toContain("(79%)");
  });
});

// --- runUsageAlertPass, with plain in-memory fakes ---

function makeStore(overrides: {
  businesses?: CappedBusiness[];
  minutes?: Record<string, number>;
  sent?: Record<string, number[]>;
  failSend?: never;
}): UsageAlertStore & { claims: string[]; releases: string[] } {
  const claimed = new Set<string>(
    Object.entries(overrides.sent ?? {}).flatMap(([id, ts]) => ts.map((t) => `${id}:${t}`))
  );
  const state = {
    claims: [] as string[],
    releases: [] as string[],
    async listCappedBusinesses() {
      return overrides.businesses ?? [];
    },
    async sumMonthMinutes(businessId: string) {
      return overrides.minutes?.[businessId] ?? 0;
    },
    async listSentThresholds(businessId: string) {
      return [...claimed].filter((k) => k.startsWith(`${businessId}:`)).map((k) => Number(k.split(":")[1]));
    },
    async claimThreshold(businessId: string, _month: string, threshold: UsageAlertThreshold) {
      const key = `${businessId}:${threshold}`;
      if (claimed.has(key)) return false;
      claimed.add(key);
      state.claims.push(key);
      return true;
    },
    async releaseThreshold(businessId: string, _month: string, threshold: UsageAlertThreshold) {
      const key = `${businessId}:${threshold}`;
      claimed.delete(key);
      state.releases.push(key);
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
};

describe("runUsageAlertPass", () => {
  it("sends the 80% alert to the operator phone and records it", async () => {
    const store = makeStore({ businesses: [demoBusiness], minutes: { "biz-demo": 85 } });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({
      store,
      sms,
      operatorPhone: "+15551230000",
      log: silentLog,
      now: new Date("2026-09-05T12:00:00.000Z"),
    });
    expect(result).toEqual({ businessesChecked: 1, alertsSent: 1, failures: 0 });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].to).toBe("+15551230000");
    expect(sms.sent[0].idempotencyKey).toBe("usage-alert:biz-demo:2026-09:80");
    expect(store.claims).toEqual(["biz-demo:80"]);
  });

  it("a second pass with the same usage sends nothing (dedupe)", async () => {
    const store = makeStore({
      businesses: [demoBusiness],
      minutes: { "biz-demo": 85 },
      sent: { "biz-demo": [80] },
    });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, operatorPhone: "+15551230000", log: silentLog });
    expect(result.alertsSent).toBe(0);
    expect(sms.sent).toHaveLength(0);
  });

  it("a jump past both thresholds sends ONE text (the 100%) and claims 80 silently", async () => {
    const store = makeStore({ businesses: [demoBusiness], minutes: { "biz-demo": 130 } });
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, operatorPhone: "+15551230000", log: silentLog });
    expect(result.alertsSent).toBe(1);
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].body).toContain("Cap reached");
    expect(store.claims.sort()).toEqual(["biz-demo:100", "biz-demo:80"]);
  });

  it("a failed send releases the claim so the next pass retries", async () => {
    const store = makeStore({ businesses: [demoBusiness], minutes: { "biz-demo": 85 } });
    const failing = makeSms("fail");
    const first = await runUsageAlertPass({ store, sms: failing, operatorPhone: "+15551230000", log: silentLog });
    expect(first).toEqual({ businessesChecked: 1, alertsSent: 0, failures: 1 });
    expect(store.releases).toEqual(["biz-demo:80"]);

    const working = makeSms("ok");
    const second = await runUsageAlertPass({ store, sms: working, operatorPhone: "+15551230000", log: silentLog });
    expect(second.alertsSent).toBe(1);
  });

  it("one business erroring does not block the others", async () => {
    const broken: CappedBusiness = { business_id: "biz-broken", name: "Broken", monthly_minute_cap: 100 };
    const store = makeStore({
      businesses: [broken, demoBusiness],
      minutes: { "biz-demo": 90 },
    });
    store.sumMonthMinutes = async (businessId: string) => {
      if (businessId === "biz-broken") throw new Error("db exploded");
      return 90;
    };
    const sms = makeSms("ok");
    const result = await runUsageAlertPass({ store, sms, operatorPhone: "+15551230000", log: silentLog });
    expect(result).toEqual({ businessesChecked: 2, alertsSent: 1, failures: 1 });
  });
});
