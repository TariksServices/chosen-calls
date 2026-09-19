/**
 * One-shot agent updater for the spam-vs-vendor boundary + dead-air
 * experiment (2026-08-26): pushes all pending agent-side changes in a
 * single PATCH.
 *
 *   1. caller_category extraction description gains the VENDOR-VS-SPAM
 *      RULE (idempotent via marker). Found live: two identical
 *      "Premier Lead Solutions — we help agents get more listings"
 *      test calls split spam/vendor — the model read "calling from a
 *      company" as vendor. Vendor = existing business relationship;
 *      an unsolicited pitch selling TO the business = spam.
 *   2. prompt.prompt <- the repo's spoken region, carrying the matching
 *      §4.4/§4.6 boundary text.
 *   3. Dead-air experiment: built_in_tools.end_call.force_pre_tool_speech
 *      = true — if the model ever invokes end_call before finishing its
 *      goodbye, the goodbye plays as pre-tool speech and teardown starts
 *      the moment the audio ends, instead of a spoken turn + a separate
 *      tool turn. Measured baseline (2026-08-26 test calls): tool fires
 *      1s after the goodbye, line drops 3-5s later.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After a successful run: re-arm the gate on the
 * printed new version, run verify:agent, then delete the temp key.
 *
 * RETIRED 2026-09-19 (review pass 19, #4): refuses to run — see main().
 * Formerly: npm run update:agent-spamvendor (npm script removed).
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

const RULE_MARKER = "VENDOR-VS-SPAM RULE";
const VENDOR_VS_SPAM_RULE =
  " VENDOR-VS-SPAM RULE: vendor means a service provider with an EXISTING business relationship " +
  "(contractor, photographer, stager, inspector, title company) calling about ongoing or existing work. " +
  "An unsolicited sales, marketing, or lead-generation pitch selling services TO the business " +
  "(\"we help agents get more listings\", cold pitches from companies the business has never worked with) " +
  "is spam, NOT vendor — even when the caller names a company.";

async function main(): Promise<void> {
  // RETIRED (review pass 19, 2026-09-19, finding 4). Change 3 above —
  // force_pre_tool_speech=true — was rolled back on 2026-08-26
  // (scripts/update-agent-rollback-pretool.ts) after the model spoke
  // internal tool metadata to a live caller and teardown stretched to
  // ~19 s. Changes 1 and 2 are live and idempotent. A re-run today
  // would put the fault back on the demo agent as an unarmed version,
  // and the printed "re-arm" line would bless it. Kept as the record of
  // what was done; refuses to touch the live agent.
  console.error(
    "REFUSING: update-agent-spamvendor is retired — it re-enables force_pre_tool_speech, which was rolled back on 2026-08-26 (see scripts/update-agent-rollback-pretool.ts). Its other changes are already live. Nothing was changed."
  );
  process.exit(1);
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    conversation_config?: {
      agent?: { prompt?: { built_in_tools?: Record<string, unknown> } };
    };
    platform_settings?: { data_collection?: Record<string, { description?: string }> };
  };

  // 1. caller_category description (idempotent).
  const dc = agent.platform_settings?.data_collection ?? {};
  const categorySpec = dc.caller_category;
  if (!categorySpec) throw new Error("caller_category not found in data_collection");
  let categoryUpdated = false;
  if (!(categorySpec.description ?? "").includes(RULE_MARKER)) {
    categorySpec.description = `${(categorySpec.description ?? "").trim()}${VENDOR_VS_SPAM_RULE}`;
    categoryUpdated = true;
  }

  // 3. Dead-air experiment on end_call — modify the existing config
  // object so every other setting on the tool is preserved exactly.
  const builtIn = agent.conversation_config?.agent?.prompt?.built_in_tools as
    | Record<string, { force_pre_tool_speech?: boolean } | null>
    | undefined;
  const endCall = builtIn?.end_call;
  if (!endCall || typeof endCall !== "object") {
    throw new Error("end_call is not present in built_in_tools — is the system tool still enabled?");
  }
  endCall.force_pre_tool_speech = true;

  // 2. Prompt from the repo's spoken region (§4.4/§4.6 boundary text).
  const promptFile = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config: { agent: { prompt: { prompt: spokenPrompt, built_in_tools: builtIn } } },
      platform_settings: { data_collection: dc },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log(`PATCH OK — caller_category rule ${categoryUpdated ? "added" : "already present"}; end_call.force_pre_tool_speech=true`);
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-spamvendor failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
