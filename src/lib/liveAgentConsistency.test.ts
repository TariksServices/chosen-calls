import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import {
  evaluateLiveAgent,
  extractSpokenPrompt,
  significantLines,
  liveAgentStateBlocks,
  getCachedLiveAgentConsistency,
  peekLiveAgentConsistency,
  LIVE_AGENT_MAX_STALE_MS,
  resetLiveAgentConsistencyForTests,
  LIVE_AGENT_ERROR_GRACE_MS,
  AGENT_PROMPT_FILES,
} from "./liveAgentConsistency";
import { readFileSync } from "node:fs";

const APPROVED_VERSION = "agtvrsn_approved";
const PROMPT = "## 1. Identity\nYou are the assistant.\n## 2. Rules\nBe honest.";

function liveAgent(overrides: {
  version_id?: unknown;
  prompt?: unknown;
  first_message?: unknown;
  privacy?: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    version_id: overrides.version_id !== undefined ? overrides.version_id : APPROVED_VERSION,
    conversation_config: {
      agent: {
        first_message:
          overrides.first_message !== undefined
            ? overrides.first_message
            : "Thank you for calling, this is an automated assistant.",
        prompt: { prompt: overrides.prompt !== undefined ? overrides.prompt : PROMPT },
      },
    },
    platform_settings: {
      privacy:
        overrides.privacy !== undefined
          ? overrides.privacy
          : { record_voice: false, retention_days: 90 },
    },
  };
}

const baseInputs = {
  approvedVersionId: APPROVED_VERSION,
  requiredDisclosurePhrase: "automated assistant",
  approvedGreeting: "Thank you for calling, this is an automated assistant.",
  callsRecorded: false,
  dataRetentionDays: 90,
  repoSpokenPrompt: PROMPT,
};

describe("evaluateLiveAgent", () => {
  it("passes a fully consistent agent", () => {
    expect(evaluateLiveAgent({ ...baseInputs, agent: liveAgent({}) })).toEqual([]);
  });

  it("blank-line differences in the prompt are insignificant (the ElevenLabs editor strips them)", () => {
    const stripped = PROMPT.split("\n").filter((l) => l.trim() !== "").join("\n");
    const padded = PROMPT.split("\n").join("\n\n");
    expect(evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ prompt: stripped }) })).toEqual([]);
    expect(evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ prompt: padded }) })).toEqual([]);
  });

  it("flags a live version that is not the armed approved version, and an unarmed gate", () => {
    const wrongVersion = evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ version_id: "agtvrsn_other" }) });
    expect(wrongVersion.join("\n")).toContain("NOT the approved version");
    const unarmed = evaluateLiveAgent({ ...baseInputs, approvedVersionId: null, agent: liveAgent({}) });
    expect(unarmed.join("\n")).toContain("gate is not armed");
  });

  it("flags real prompt content differences", () => {
    const changed = PROMPT.replace("Be honest.", "Improvise freely.");
    const problems = evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ prompt: changed }) });
    expect(problems.join("\n")).toContain("differs from the repo spoken region");
  });

  it("flags a missing first_message when a greeting is approved, even with no disclosure phrase configured (review fix, 2026-08-26)", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      requiredDisclosurePhrase: null,
      agent: liveAgent({ first_message: null }),
    });
    expect(problems.join("\n")).toContain("approved greeting cannot be verified");
  });

  it("flags a first_message missing the disclosure phrase", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ first_message: "Hello, how can I help?" }),
    });
    expect(problems.join("\n")).toContain("required disclosure phrase");
  });

  it("flags platform recording on while the approved policy is recording off (audit #1's live finding)", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ privacy: { record_voice: true, retention_days: -1 } }),
    });
    const joined = problems.join("\n");
    expect(joined).toContain("record_voice is true but the approved recording policy is false");
    expect(joined).toContain("retention_days is -1 (keep forever)");
  });

  it("requires retention to EQUAL the approved policy exactly — longer AND shorter both fail (audit #3, fifth pass)", () => {
    const tooLong = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ privacy: { record_voice: false, retention_days: 365 } }),
    });
    expect(tooLong.join("\n")).toContain("retains data beyond approval");
    // Shorter deletes data before the approved window — breaking delayed
    // reconciliation/audit — and previously passed silently.
    const tooShort = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ privacy: { record_voice: false, retention_days: 30 } }),
    });
    expect(tooShort.join("\n")).toContain("deletes data before the approved window");
    const missing = evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ privacy: null }) });
    expect(missing.join("\n")).toContain("recording state unverifiable");
  });

  it("rejects non-integer/negative/NaN retention values that dodged the old 'exceeds' comparison", () => {
    for (const bad of [5.5, -7, Number.NaN, Number.POSITIVE_INFINITY]) {
      const problems = evaluateLiveAgent({
        ...baseInputs,
        agent: liveAgent({ privacy: { record_voice: false, retention_days: bad } }),
      });
      expect(problems.join("\n"), String(bad)).toContain("not a non-negative integer");
    }
  });

  it("flags a NEGATED disclosure in the live first_message (audit #4, fifth pass)", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ first_message: "Don't worry, this is not an automated assistant." }),
    });
    expect(problems.join("\n")).toContain("NEGATED form");
  });

  it("flags a greeting that contains the disclosure phrase but is NOT the approved wording (found by ear, 2026-08-24)", () => {
    // The exact real-world miss: a stale business name in the greeting
    // kept every check green because "automated assistant" was present.
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({
        first_message: "Thank you for calling Some Old Name, this is an automated assistant. How can I help?",
      }),
    });
    expect(problems.join("\n")).toContain("does not match the approved greeting text");
  });

  it("accepts the approved greeting with insignificant whitespace differences", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ first_message: "  Thank you for calling,   this is an automated assistant. " }),
    });
    expect(problems).toEqual([]);
  });

  it("skips the greeting-equality check when no approved greeting is provided", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      approvedGreeting: null,
      agent: liveAgent({ first_message: "Anything with an automated assistant mention." }),
    });
    expect(problems).toEqual([]);
  });
});

describe("liveAgentStateBlocks (audit #1/#2, fifth pass)", () => {
  const now = 1_700_000_000_000;

  it("blocks on a proven mismatch, allows on ok", () => {
    expect(liveAgentStateBlocks({ status: "mismatch", problems: ["x"] }, now)).toBe(true);
    expect(liveAgentStateBlocks({ status: "ok" }, now)).toBe(false);
  });

  it("blocks immediately when the check is unconfigured (missing API key = operator error, not an outage)", () => {
    expect(
      liveAgentStateBlocks({ status: "error", message: "no key", notConfigured: true, errorSinceMs: now }, now)
    ).toBe(true);
  });

  it("allows a fresh transient error but blocks once the blind streak exceeds the grace window", () => {
    const fresh = { status: "error" as const, message: "HTTP 502", notConfigured: false, errorSinceMs: now - 60_000 };
    expect(liveAgentStateBlocks(fresh, now)).toBe(false);
    const stale = {
      status: "error" as const,
      message: "HTTP 502",
      notConfigured: false,
      errorSinceMs: now - LIVE_AGENT_ERROR_GRACE_MS - 1,
    };
    expect(liveAgentStateBlocks(stale, now)).toBe(true);
  });
});

describe("durable blind-streak + credential classification (sixth pass)", () => {
  const BUSINESS_ROW = {
    business_id: "b-1",
    agent_id: "agent-1",
    approved_agent_version_id: "agtvrsn_approved",
    required_automated_disclosure_phrase: "automated assistant",
    calls_recorded: false,
    data_retention_days: 90,
  };

  function makeSupabase(options: {
    persistedSince?: string | null;
    // Supabase reports failures as { error } return values, never
    // throws — these simulate exactly that shape (seventh pass).
    readError?: boolean;
    upsertError?: boolean;
    deleteError?: boolean;
  }) {
    const upserts: Record<string, unknown>[] = [];
    const deletes: string[] = [];
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === "businesses") {
          return { select: () => ({ not: async () => ({ data: [BUSINESS_ROW], error: null }) }) };
        }
        // operational_state
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                options.readError
                  ? { data: null, error: { message: "connection reset" } }
                  : {
                      data:
                        options.persistedSince != null ? { value: { since: options.persistedSince } } : null,
                      error: null,
                    },
            }),
          }),
          upsert: async (row: Record<string, unknown>) => {
            upserts.push(row);
            return options.upsertError ? { error: { message: "permission denied" } } : { error: null };
          },
          delete: () => ({
            eq: async (_col: string, key: string) => {
              deletes.push(key);
              return options.deleteError ? { error: { message: "timeout" } } : { error: null };
            },
          }),
        };
      }),
    } as unknown as SupabaseClient<Database>;
    return { supabase, upserts, deletes };
  }

  const failingFetch = (status: number) =>
    vi.fn(async () => ({ ok: false, status }) as unknown as Response) as unknown as typeof fetch;

  beforeEach(() => resetLiveAgentConsistencyForTests());

  it("adopts a PERSISTED streak start after a restart — the grace clock survives process death", async () => {
    const persistedSince = new Date(Date.now() - LIVE_AGENT_ERROR_GRACE_MS - 60_000).toISOString();
    const { supabase } = makeSupabase({ persistedSince });
    const result = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(502) });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.errorSinceMs).toBe(Date.parse(persistedSince));
      // Fresh process, but the persisted streak is already past the
      // window — blocks immediately instead of restarting the clock.
      expect(liveAgentStateBlocks(result)).toBe(true);
    }
  });

  it("starts and PERSISTS a new streak on first error; a verdict clears the durable copy", async () => {
    const first = makeSupabase({});
    const errored = await getCachedLiveAgentConsistency({
      supabase: first.supabase,
      apiKey: "k",
      fetchImpl: failingFetch(502),
    });
    expect(errored.status).toBe("error");
    expect(first.upserts.length).toBe(1);
    expect((first.upserts[0] as { key: string }).key).toBe("live_agent_check_error_streak");

    // A later check that reaches a real verdict (mismatch here — the
    // mock agent payload is empty) must clear the durable streak.
    resetLiveAgentConsistencyForTests();
    const second = makeSupabase({});
    const verdictFetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as unknown as Response);
    const verdict = await getCachedLiveAgentConsistency({
      supabase: second.supabase,
      apiKey: "k",
      fetchImpl: verdictFetch as unknown as typeof fetch,
    });
    expect(verdict.status).toBe("mismatch");
    expect(second.deletes).toContain("live_agent_check_error_streak");
  });

  it("401/403 are operator-credential errors with NO grace window; 5xx stays transient", async () => {
    for (const status of [401, 403]) {
      resetLiveAgentConsistencyForTests();
      const { supabase } = makeSupabase({});
      const result = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(status) });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.notConfigured, `HTTP ${status}`).toBe(true);
        expect(liveAgentStateBlocks(result)).toBe(true); // immediate, streak age irrelevant
      }
    }
    resetLiveAgentConsistencyForTests();
    const { supabase } = makeSupabase({});
    const transient = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(503) });
    if (transient.status === "error") {
      expect(transient.notConfigured).toBe(false);
      expect(liveAgentStateBlocks(transient)).toBe(false); // fresh streak, within grace
    }
  });

  it("a FUTURE-DATED persisted streak fails closed — never an unbounded negative-age window (eighth pass)", async () => {
    const future = new Date(Date.now() + 24 * 3600_000).toISOString();
    const { supabase } = makeSupabase({ persistedSince: future });
    const result = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(502) });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.errorSinceMs).toBe(0); // treated as already expired
      expect(liveAgentStateBlocks(result)).toBe(true);
    }
  });

  it("a CORRUPT persisted streak value fails closed — never overwritten with a fresh window (eighth pass)", async () => {
    for (const corrupt of ["garbage-not-a-date", ""]) {
      resetLiveAgentConsistencyForTests();
      const { supabase, upserts } = makeSupabase({ persistedSince: corrupt });
      const result = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(502) });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.errorSinceMs, corrupt).toBe(0);
        expect(liveAgentStateBlocks(result)).toBe(true);
      }
      expect(upserts, corrupt).toHaveLength(0); // corrupt state is NOT papered over
    }
  });

  it("a FAILED streak read fails closed — no fresh 6-hour window is granted (seventh pass)", async () => {
    const { supabase } = makeSupabase({ readError: true });
    const result = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(502) });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.errorSinceMs).toBe(0); // treated as already expired
      expect(liveAgentStateBlocks(result)).toBe(true);
    }
  });

  it("a FAILED streak persist fails closed — a per-process-only bound is the original bug (seventh pass)", async () => {
    const { supabase, upserts } = makeSupabase({ upsertError: true });
    const result = await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: failingFetch(502) });
    expect(upserts.length).toBe(1); // the persist was attempted...
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.errorSinceMs).toBe(0); // ...and its failure blocks
      expect(liveAgentStateBlocks(result)).toBe(true);
    }
  });

  it("a FAILED streak clear is tolerated — the verdict still lands; a stale row only ever blocks EARLIER", async () => {
    const { supabase, deletes } = makeSupabase({ deleteError: true });
    const verdictFetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as unknown as Response);
    const result = await getCachedLiveAgentConsistency({
      supabase,
      apiKey: "k",
      fetchImpl: verdictFetch as unknown as typeof fetch,
    });
    expect(deletes.length).toBe(1); // the clear was attempted and failed...
    expect(result.status).toBe("mismatch"); // ...but the verdict is unaffected
  });
});

describe("extractSpokenPrompt", () => {
  it("keeps only the marker-bounded region and strips single- and multi-line comments", () => {
    const md = [
      "# Maintainer header",
      "<!-- spoken-prompt:start -->",
      "Spoken line one.",
      "<!-- faq-topic: hours -->",
      "FAQ answer stays.",
      "<!-- a comment",
      "spanning lines -->",
      "Spoken line two.",
      "<!-- spoken-prompt:end -->",
      "Maintainer notes below.",
    ].join("\n");
    const extracted = extractSpokenPrompt(md);
    expect(significantLines(extracted)).toEqual(["Spoken line one.", "FAQ answer stays.", "Spoken line two."]);
  });

  it("a prose MENTION of the marker text does not terminate the region (the old sed bug)", () => {
    const md = [
      "<!-- spoken-prompt:start -->",
      "This line mentions spoken-prompt:end in prose.",
      "Still inside.",
      "<!-- spoken-prompt:end -->",
    ].join("\n");
    expect(significantLines(extractSpokenPrompt(md))).toEqual([
      "This line mentions spoken-prompt:end in prose.",
      "Still inside.",
    ]);
  });

  // Review pass 8: a drifted marker used to make extraction silently
  // return "" — which every patch script would then have PATCHed onto
  // the live agent as its entire prompt, with verify:agent passing
  // (empty repo baseline vs empty live prompt). Both drift shapes must
  // throw instead.
  it("throws when the start marker line has drifted (trailing whitespace)", () => {
    const md = ["<!-- spoken-prompt:start --> ", "Spoken line.", "<!-- spoken-prompt:end -->"].join("\n");
    expect(() => extractSpokenPrompt(md)).toThrow(/expected exactly one/);
  });

  it("throws when the end marker was deleted", () => {
    const md = ["<!-- spoken-prompt:start -->", "Spoken line."].join("\n");
    expect(() => extractSpokenPrompt(md)).toThrow(/expected exactly one/);
  });

  it("throws when no markers exist at all", () => {
    expect(() => extractSpokenPrompt("just a plain file")).toThrow(/expected exactly one/);
  });

  it("throws when the region exists but holds no significant lines", () => {
    const md = ["<!-- spoken-prompt:start -->", "", "<!-- a comment -->", "<!-- spoken-prompt:end -->"].join("\n");
    expect(() => extractSpokenPrompt(md)).toThrow(/no significant lines/);
  });

  it("throws on duplicate marker pairs (ambiguous region)", () => {
    const md = [
      "<!-- spoken-prompt:start -->",
      "One.",
      "<!-- spoken-prompt:end -->",
      "<!-- spoken-prompt:start -->",
      "Two.",
      "<!-- spoken-prompt:end -->",
    ].join("\n");
    expect(() => extractSpokenPrompt(md)).toThrow(/expected exactly one/);
  });
});

describe("multi-business verdicts and number-to-agent binding (review pass 14)", () => {
  const DEMO_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
  const repoPrompt = extractSpokenPrompt(readFileSync(AGENT_PROMPT_FILES[DEMO_ID], "utf8"));
  const DEMO_NUMBER = "+15717081709";
  const OTHER_NUMBER = "+14432251416";
  const rowA = {
    business_id: "b-a",
    agent_id: DEMO_ID,
    phone_number: DEMO_NUMBER,
    approved_agent_version_id: APPROVED_VERSION,
    required_automated_disclosure_phrase: "automated assistant",
    greeting: null,
    calls_recorded: false,
    data_retention_days: 90,
  };
  const rowB = { ...rowA, business_id: "b-b", agent_id: "agent-b", phone_number: OTHER_NUMBER };

  function supabaseWith(rows: Record<string, unknown>[]) {
    const deletes: string[] = [];
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === "businesses") {
          return { select: () => ({ not: async () => ({ data: rows, error: null }) }) };
        }
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
          upsert: async () => ({ error: null }),
          delete: () => ({
            eq: async (_col: string, key: string) => {
              deletes.push(key);
              return { error: null };
            },
          }),
        };
      }),
    } as unknown as SupabaseClient<Database>;
    return { supabase, deletes };
  }

  // Routes by URL suffix; anything unrouted is a 404.
  function routedFetch(routes: Record<string, { status: number; body?: unknown }>) {
    return vi.fn(async (url: string | URL) => {
      const key = Object.keys(routes).find((suffix) => String(url).endsWith(suffix));
      const route = key === undefined ? { status: 404 } : routes[key];
      return {
        ok: route.status >= 200 && route.status < 300,
        status: route.status,
        json: async () => route.body,
      } as unknown as Response;
    }) as unknown as typeof fetch;
  }

  const numbersOk = [
    { phone_number: DEMO_NUMBER, assigned_agent: { agent_id: DEMO_ID } },
    { phone_number: OTHER_NUMBER, assigned_agent: { agent_id: "agent-b" } },
  ];
  const goodA = liveAgent({ prompt: repoPrompt });
  const recordingA = liveAgent({ prompt: repoPrompt, privacy: { record_voice: true, retention_days: 90 } });

  beforeEach(() => resetLiveAgentConsistencyForTests());

  it("everything consistent, number bound to the approved agent -> ok", async () => {
    const { supabase, deletes } = supabaseWith([rowA]);
    const result = await getCachedLiveAgentConsistency({
      supabase,
      apiKey: "k",
      fetchImpl: routedFetch({ "/v1/convai/phone-numbers": { status: 200, body: numbersOk }, [`/agents/${DEMO_ID}`]: { status: 200, body: goodA } }),
    });
    expect(result).toEqual({ status: "ok" });
    expect(deletes).toContain("live_agent_check_error_streak");
  });

  // 2026-10-09 (Render "health check timed out after 5 seconds"):
  // stale-while-revalidate — an expired verdict is answered immediately
  // while ONE background refresh runs; staleness is bounded.
  describe("background refresh (2026-10-09)", () => {
    const TTL_PLUS = 10 * 60_000 + 1_000;
    const okFetch = () =>
      routedFetch({ "/v1/convai/phone-numbers": { status: 200, body: numbersOk }, [`/agents/${DEMO_ID}`]: { status: 200, body: goodA } });
    const mismatchFetch = () =>
      routedFetch({ "/v1/convai/phone-numbers": { status: 200, body: numbersOk }, [`/agents/${DEMO_ID}`]: { status: 200, body: recordingA } });
    function held(inner: typeof fetch) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const calls = { n: 0 };
      const f = (async (...args: Parameters<typeof fetch>) => {
        calls.n += 1;
        await gate;
        return inner(...args);
      }) as typeof fetch;
      return { f, release, calls };
    }
    const flush = async () => {
      for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
    };
    let clock = 1_800_000_000_000;
    beforeEach(() => {
      clock = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
    });
    afterEach(() => vi.restoreAllMocks());

    it("an expired verdict is answered immediately while one background refresh runs", async () => {
      const { supabase } = supabaseWith([rowA]);
      expect(await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: okFetch() })).toEqual({ status: "ok" });
      clock += TTL_PLUS;
      const slow = held(mismatchFetch());
      const answered = await Promise.race([
        getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: slow.f }),
        new Promise((r) => setTimeout(() => r("waited"), 50)),
      ]);
      expect(answered).toEqual({ status: "ok" }); // last verdict, not a wait
      // A second caller during the refresh does not start another one.
      await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: slow.f });
      await flush();
      const fetchesAfterTwoCallers = slow.calls.n;
      slow.release();
      await flush();
      expect(slow.calls.n).toBe(fetchesAfterTwoCallers + 1); // the same refresh finishing its second fetch, no new refresh
      expect((await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: okFetch() })).status).toBe("mismatch");
    });

    it("past the staleness limit the gate waits for a fresh verdict", async () => {
      const { supabase } = supabaseWith([rowA]);
      await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: okFetch() });
      clock += LIVE_AGENT_MAX_STALE_MS + 1_000;
      expect((await getCachedLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: mismatchFetch() })).status).toBe("mismatch");
    });

    it("peek never waits: null before the first verdict, then the verdict with its age", async () => {
      const { supabase } = supabaseWith([rowA]);
      const slow = held(okFetch());
      expect(peekLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: slow.f })).toBeNull();
      slow.release();
      await flush();
      clock += 5_000;
      expect(peekLiveAgentConsistency({ supabase, apiKey: "k", fetchImpl: okFetch() })).toEqual({ result: { status: "ok" }, ageMs: 5_000 });
    });
  });

  it("a proven mismatch on one business is NOT masked by another business's fetch failure", async () => {
    const { supabase } = supabaseWith([rowA, rowB]);
    const result = await getCachedLiveAgentConsistency({
      supabase,
      apiKey: "k",
      fetchImpl: routedFetch({
        "/v1/convai/phone-numbers": { status: 200, body: numbersOk },
        [`/agents/${DEMO_ID}`]: { status: 200, body: recordingA },
        "/agents/agent-b": { status: 503 },
      }),
    });
    expect(result.status).toBe("mismatch");
    if (result.status === "mismatch") {
      const joined = result.problems.join("\n");
      expect(joined).toContain("business b-a: ElevenLabs record_voice is true");
      expect(joined).toContain("check incomplete:");
      expect(joined).toContain("business b-b");
      expect(joined).toContain("HTTP 503");
    }
    expect(liveAgentStateBlocks(result)).toBe(true);
  });

  it("a 404 agent is a PROVEN problem, never a transient error", async () => {
    const { supabase } = supabaseWith([rowA, rowB]);
    const result = await getCachedLiveAgentConsistency({
      supabase,
      apiKey: "k",
      fetchImpl: routedFetch({ "/v1/convai/phone-numbers": { status: 200, body: numbersOk }, [`/agents/${DEMO_ID}`]: { status: 200, body: goodA } }),
    });
    expect(result.status).toBe("mismatch");
    if (result.status === "mismatch") {
      expect(result.problems.join("\n")).toContain("agent agent-b does not exist on ElevenLabs (HTTP 404)");
    }
  });

  it("no proven problem but one agent unreachable -> error (transient) naming that business", async () => {
    const { supabase } = supabaseWith([rowA, { ...rowB, agent_id: "agent-c", phone_number: null }]);
    const result = await getCachedLiveAgentConsistency({
      supabase,
      apiKey: "k",
      fetchImpl: routedFetch({
        "/v1/convai/phone-numbers": { status: 200, body: numbersOk },
        [`/agents/${DEMO_ID}`]: { status: 200, body: goodA },
        "/agents/agent-c": { status: 503 },
      }),
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.notConfigured).toBe(false);
      expect(result.message).toContain("business b-b");
      expect(result.message).toContain("HTTP 503");
    }
  });

  it("a business number assigned to a DIFFERENT agent is a mismatch", async () => {
    const { supabase } = supabaseWith([rowA]);
    const result = await getCachedLiveAgentConsistency({
      supabase,
      apiKey: "k",
      fetchImpl: routedFetch({
        "/v1/convai/phone-numbers": { status: 200, body: [{ phone_number: DEMO_NUMBER, assigned_agent: { agent_id: "agent-copy" } }] },
        [`/agents/${DEMO_ID}`]: { status: 200, body: goodA },
      }),
    });
    expect(result.status).toBe("mismatch");
    if (result.status === "mismatch") {
      expect(result.problems.join("\n")).toContain("assigned to agent agent-copy, NOT this business's approved agent");
    }
  });

  it("a business number missing from the workspace is a mismatch; an unfetchable list is an error", async () => {
    const missing = supabaseWith([rowA]);
    const gone = await getCachedLiveAgentConsistency({
      supabase: missing.supabase,
      apiKey: "k",
      fetchImpl: routedFetch({ "/v1/convai/phone-numbers": { status: 200, body: [] }, [`/agents/${DEMO_ID}`]: { status: 200, body: goodA } }),
    });
    expect(gone.status).toBe("mismatch");
    if (gone.status === "mismatch") expect(gone.problems.join("\n")).toContain("is not in the ElevenLabs workspace");

    resetLiveAgentConsistencyForTests();
    const unfetchable = supabaseWith([rowA]);
    const errored = await getCachedLiveAgentConsistency({
      supabase: unfetchable.supabase,
      apiKey: "k",
      fetchImpl: routedFetch({ "/v1/convai/phone-numbers": { status: 502 }, [`/agents/${DEMO_ID}`]: { status: 200, body: goodA } }),
    });
    expect(errored.status).toBe("error");
    if (errored.status === "error") expect(errored.message).toContain("phone-number list fetch failed: HTTP 502");
  });
});
