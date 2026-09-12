/**
 * Tests for the daily drift-check alert pass (src/lib/agentDriftAlert.ts):
 *   - an "ok" verdict sends nothing and touches no state
 *   - a mismatch texts the operator with per-business NAMES, not UUIDs,
 *     and records proof only after the provider accepts
 *   - an error verdict (check could not run) ALSO texts — "can't verify"
 *     is never silent
 *   - the identical problem list is not re-texted inside the repeat
 *     window; a different list is; the same list after the window is
 *   - fingerprints are order-independent
 *   - a failed send leaves no proof (next run retries)
 *   - a store read failure fails toward alerting
 *   - no SMS channel → verdict still returned, alert marked no_channel
 */

import { describe, it, expect } from "vitest";
import type { LiveAgentConsistencyResult } from "./liveAgentConsistency";
import type { SmsProvider } from "./notificationProviders";
import {
  composeDriftAlertSms,
  driftFingerprint,
  mergeSignatureCensus,
  runDriftCheckPass,
  type DriftAlertRecord,
  type DriftAlertStore,
} from "./agentDriftAlert";

const BIZ_A = "51bc7979-ac43-4e8a-bb1e-d2c7db87900d";
const BIZ_B = "9d98a522-ae0d-4d32-aa5a-a22b1d4154c3";
const NAMES = new Map([
  [BIZ_A, "Sabrina McKinney with Keller Williams"],
  [BIZ_B, "Harborview Realty"],
]);
const OPERATOR = "+15555550142";
const NOW = new Date("2026-09-09T12:30:00.000Z");

const mismatch: LiveAgentConsistencyResult = {
  status: "mismatch",
  problems: [
    `business ${BIZ_A}: live version_id agtvrsn_new is not the approved agtvrsn_old`,
    `business ${BIZ_B}: platform record_voice is true but calls_recorded is false`,
  ],
};
const errorResult: LiveAgentConsistencyResult = {
  status: "error",
  message: "ElevenLabs agent fetch failed for business x: HTTP 503",
  notConfigured: false,
  errorSinceMs: NOW.getTime(),
};

function makeSms(outcome: "ok" | "fail"): SmsProvider & { sent: { to: string; body: string; idempotencyKey: string }[] } {
  const sent: { to: string; body: string; idempotencyKey: string }[] = [];
  return {
    name: "fake",
    sent,
    async send(args) {
      sent.push({ to: args.to, body: args.body, idempotencyKey: args.idempotencyKey });
      return outcome === "ok"
        ? { ok: true, providerMessageId: "SM123" }
        : { ok: false, error: "provider down", retryable: true };
    },
  };
}

function makeStore(initial: DriftAlertRecord | null = null, readFails = false) {
  const state = { record: initial, writes: 0 };
  const store: DriftAlertStore = {
    async readLastAlert() {
      if (readFails) throw new Error("db unreachable");
      return state.record;
    },
    async writeLastAlert(record) {
      state.record = record;
      state.writes += 1;
    },
  };
  return { store, state };
}

const quietLog = { info: () => {}, warn: () => {}, error: () => {} };

function pass(overrides: Partial<Parameters<typeof runDriftCheckPass>[0]> & { check: () => Promise<LiveAgentConsistencyResult> }) {
  const sms = makeSms("ok");
  const { store, state } = makeStore();
  return {
    sms,
    state,
    run: () =>
      runDriftCheckPass({
        store,
        sms,
        operatorPhone: OPERATOR,
        businessNames: NAMES,
        log: quietLog,
        now: NOW,
        ...overrides,
      }),
  };
}

describe("driftFingerprint", () => {
  it("is independent of problem order and distinct for different problem lists", () => {
    const reversed: LiveAgentConsistencyResult = { status: "mismatch", problems: [...mismatch.problems].reverse() };
    expect(driftFingerprint(reversed)).toBe(driftFingerprint(mismatch));
    const different: LiveAgentConsistencyResult = { status: "mismatch", problems: [mismatch.problems[0]] };
    expect(driftFingerprint(different)).not.toBe(driftFingerprint(mismatch));
    expect(driftFingerprint(errorResult)).not.toBe(driftFingerprint(mismatch));
  });
});

describe("composeDriftAlertSms", () => {
  it("names businesses instead of UUIDs and includes every problem", () => {
    const body = composeDriftAlertSms({ result: mismatch, businessNames: NAMES, now: NOW });
    expect(body).toContain("DRIFT ALERT (2026-09-09 12:30 UTC)");
    expect(body).toContain("- Sabrina McKinney with Keller Williams: live version_id agtvrsn_new");
    expect(body).toContain("- Harborview Realty: platform record_voice is true");
    expect(body).not.toContain(BIZ_A);
    expect(body).toContain("Never click Publish");
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });

  it("leaves an unknown business id untouched rather than dropping the problem", () => {
    const unknown: LiveAgentConsistencyResult = {
      status: "mismatch",
      problems: ["business 00000000-0000-0000-0000-000000000000: something"],
    };
    const body = composeDriftAlertSms({ result: unknown, businessNames: NAMES, now: NOW });
    expect(body).toContain("- business 00000000-0000-0000-0000-000000000000: something");
  });

  it("describes an error verdict as a failed check, distinguishing credential from transient causes", () => {
    const transient = composeDriftAlertSms({ result: errorResult, businessNames: NAMES, now: NOW });
    expect(transient).toContain("DRIFT CHECK FAILED");
    expect(transient).toContain("transient");
    expect(transient).toContain("HTTP 503");
    const credential = composeDriftAlertSms({
      result: { ...errorResult, notConfigured: true, message: "ELEVENLABS_API_KEY is not configured" },
      businessNames: NAMES,
      now: NOW,
    });
    expect(credential).toContain("operator credential problem");
  });
});

describe("runDriftCheckPass", () => {
  it("sends nothing and writes nothing on an ok verdict", async () => {
    const p = pass({ check: async () => ({ status: "ok" }) });
    expect(await p.run()).toEqual({ verdict: "ok" });
    expect(p.sms.sent).toEqual([]);
    expect(p.state.writes).toBe(0);
  });

  it("texts the operator on a mismatch and records proof after the provider accepts", async () => {
    const p = pass({ check: async () => mismatch });
    const result = await p.run();
    expect(result).toMatchObject({ verdict: "drift", alert: "sent", fingerprint: driftFingerprint(mismatch) });
    expect(p.sms.sent).toHaveLength(1);
    expect(p.sms.sent[0].to).toBe(OPERATOR);
    expect(p.sms.sent[0].body).toContain("Harborview Realty:");
    expect(p.sms.sent[0].idempotencyKey).toBe(`agent-drift:${driftFingerprint(mismatch)}:2026-09-09`);
    expect(p.state.record).toEqual({ fingerprint: driftFingerprint(mismatch), sentAt: NOW.toISOString() });
  });

  it("texts the operator when the check itself cannot run — can't-verify is never silent", async () => {
    const p = pass({ check: async () => errorResult });
    expect(await p.run()).toMatchObject({ verdict: "drift", alert: "sent" });
    expect(p.sms.sent[0].body).toContain("DRIFT CHECK FAILED");
  });

  it("suppresses the identical problem list inside the repeat window", async () => {
    const { store, state } = makeStore({ fingerprint: driftFingerprint(mismatch), sentAt: new Date(NOW.getTime() - 3600_000).toISOString() });
    const sms = makeSms("ok");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ verdict: "drift", alert: "suppressed_repeat" });
    expect(sms.sent).toEqual([]);
    expect(state.writes).toBe(0);
  });

  it("re-sends the identical problem list 23h later — the window is shorter than the daily cron so jitter can't skip a day (review pass 14)", async () => {
    const { store } = makeStore({ fingerprint: driftFingerprint(mismatch), sentAt: new Date(NOW.getTime() - 23 * 3600_000).toISOString() });
    const sms = makeSms("ok");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ alert: "sent" });
    expect(sms.sent).toHaveLength(1);
  });

  it("a FUTURE-DATED last alert never suppresses (review pass 14)", async () => {
    const { store } = makeStore({ fingerprint: driftFingerprint(mismatch), sentAt: new Date(NOW.getTime() + 3600_000).toISOString() });
    const sms = makeSms("ok");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ alert: "sent" });
  });

  it("re-sends the identical problem list once the repeat window has passed", async () => {
    const { store } = makeStore({ fingerprint: driftFingerprint(mismatch), sentAt: new Date(NOW.getTime() - 25 * 3600_000).toISOString() });
    const sms = makeSms("ok");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ alert: "sent" });
    expect(sms.sent).toHaveLength(1);
  });

  it("sends immediately when the problem list differs from the last alert, even minutes later", async () => {
    const { store } = makeStore({ fingerprint: "some-other-fingerprint", sentAt: new Date(NOW.getTime() - 60_000).toISOString() });
    const sms = makeSms("ok");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ alert: "sent" });
    expect(sms.sent).toHaveLength(1);
  });

  it("leaves no proof when the send fails, so the next run retries", async () => {
    const { store, state } = makeStore();
    const sms = makeSms("fail");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ alert: "send_failed" });
    expect(state.record).toBeNull();
  });

  it("fails toward alerting when the last-alert read fails", async () => {
    const { store } = makeStore(null, true);
    const sms = makeSms("ok");
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms, operatorPhone: OPERATOR, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ alert: "sent" });
    expect(sms.sent).toHaveLength(1);
  });

  it("still returns the drift verdict when no SMS channel is configured", async () => {
    const { store, state } = makeStore();
    const result = await runDriftCheckPass({ check: async () => mismatch, store, sms: null, operatorPhone: null, businessNames: NAMES, log: quietLog, now: NOW });
    expect(result).toMatchObject({ verdict: "drift", alert: "no_channel" });
    expect(state.writes).toBe(0);
  });
});

describe("mergeSignatureCensus (review pass 16, #4)", () => {
  const sig = [`business ${BIZ_A}: approved-config signature is unsigned — every webhook, text and reconcile pass for this business is refused until \`npm run approve:business -- ${BIZ_A}\` is run`];
  it("an unsigned business is a mismatch even when the live agents are fine", () => {
    expect(mergeSignatureCensus({ status: "ok" }, { problems: sig })).toEqual({ status: "mismatch", problems: sig });
  });
  it("signature problems are appended to live problems and never downgraded by a live-check error", () => {
    expect(mergeSignatureCensus(mismatch, { problems: sig })).toEqual({ status: "mismatch", problems: [...mismatch.problems, ...sig] });
    const merged = mergeSignatureCensus(errorResult, { problems: sig });
    expect(merged.status).toBe("mismatch");
    if (merged.status === "mismatch") expect(merged.problems).toEqual([...sig, `check incomplete: ${errorResult.message}`]);
  });
  it("a census that could not run is an error only when the live check was ok, otherwise rides along", () => {
    expect(mergeSignatureCensus({ status: "ok" }, { error: "census failed" })).toMatchObject({ status: "error", message: "census failed", notConfigured: false });
    expect(mergeSignatureCensus(mismatch, { error: "census failed" })).toEqual({ status: "mismatch", problems: [...mismatch.problems, "check incomplete: census failed"] });
    expect(mergeSignatureCensus(errorResult, { error: "census failed" })).toMatchObject({ status: "error", message: `${errorResult.message}; census failed` });
  });
  it("a clean census leaves the live verdict untouched", () => {
    expect(mergeSignatureCensus({ status: "ok" }, { problems: [] })).toEqual({ status: "ok" });
    expect(mergeSignatureCensus(mismatch, { problems: [] })).toBe(mismatch);
  });
  it("the alert text names the business for a signature problem and keeps the opt-out line last", () => {
    const body = composeDriftAlertSms({ result: { status: "mismatch", problems: sig }, businessNames: NAMES, now: NOW });
    expect(body).toContain("- Sabrina McKinney with Keller Williams: approved-config signature is unsigned");
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });
});
