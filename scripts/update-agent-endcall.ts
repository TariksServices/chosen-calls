/**
 * One-shot agent updater for the hangup-reliability + spelled-name cycle
 * (2026-08-26): pushes all pending agent-side changes in a single PATCH.
 *
 *   1. built_in_tools.end_call.description — was EMPTY (found 2026-08-26
 *      after two calls where the model spoke its goodbye but never
 *      invoked the tool; both ended "Call ended by remote party"). The
 *      tool schema is what the model sees at invocation-decision time;
 *      an imperative description there is the strongest lever available.
 *   2. prompt.prompt <- the repo's spoken region (extractSpokenPrompt),
 *      carrying the new spelled-name read-back rule.
 *   3. SPELLED-NAME RULE appended to the three name extraction fields
 *      (idempotent via marker): a caller-spelled name overrides the
 *      transcript's rendering ("Tarik" spelled T-A-R-I-K must never be
 *      recorded as "Tariq").
 *   4. "Tarik" added to the ASR keyword list (demo-caller name; helps
 *      first-pass recognition — the spelled-name rule is the general
 *      fix, this is the cheap assist).
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After a successful run: re-arm the gate on the
 * printed new version, run verify:agent, then delete the temp key.
 *
 * Usage: npm run update:agent-endcall
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

const END_CALL_DESCRIPTION =
  "End the phone call. You MUST invoke this tool immediately after speaking your goodbye " +
  "(\"Thanks for calling Harborview Realty — have a good day\") — in the same turn, with no pause " +
  "and no waiting for the caller to respond. Never leave the line open after saying goodbye. " +
  "The only reason not to invoke it right after the goodbye is the caller starting to say " +
  "something new first — answer them, close again, then invoke it.";

const SPELLED_NAME_MARKER = "SPELLED-NAME RULE";
const SPELLED_NAME_RULE =
  " SPELLED-NAME RULE: If the caller spelled their name out letter by letter at any point, " +
  "reconstruct the name from exactly those letters and output that spelling — it overrides " +
  "however the transcript rendered the name and any more common spelling of it.";
const NAME_FIELDS = ["buyer_name", "seller_name", "caller_name"];

const ASR_KEYWORD_TO_ADD = "Tarik";

async function main(): Promise<void> {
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
      asr?: { keywords?: string[] };
      agent?: { prompt?: { built_in_tools?: Record<string, unknown> } };
    };
    platform_settings?: { data_collection?: Record<string, { description?: string }> };
  };

  // 1. end_call tool description — modify the existing config object so
  // every other setting on the tool is preserved exactly.
  const builtIn = agent.conversation_config?.agent?.prompt?.built_in_tools as
    | Record<string, { description?: string } | null>
    | undefined;
  const endCall = builtIn?.end_call;
  if (!endCall || typeof endCall !== "object") {
    throw new Error("end_call is not present in built_in_tools — is the system tool still enabled?");
  }
  endCall.description = END_CALL_DESCRIPTION;

  // 2. Spelled-name rule on the name extraction fields (idempotent).
  const dc = agent.platform_settings?.data_collection ?? {};
  let updatedFields = 0;
  for (const field of NAME_FIELDS) {
    const spec = dc[field];
    if (!spec) {
      console.warn(`field ${field} not found in data_collection — skipping`);
      continue;
    }
    if ((spec.description ?? "").includes(SPELLED_NAME_MARKER)) continue;
    spec.description = `${(spec.description ?? "").trim()}${SPELLED_NAME_RULE}`;
    updatedFields += 1;
  }

  // 3. ASR keyword (idempotent, preserves the existing list).
  const keywords = agent.conversation_config?.asr?.keywords ?? [];
  const keywordAdded = !keywords.includes(ASR_KEYWORD_TO_ADD);
  const newKeywords = keywordAdded ? [...keywords, ASR_KEYWORD_TO_ADD] : keywords;

  // 4. Prompt from the repo's spoken region (spelled-name read-back rule).
  const promptFile = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config: {
        asr: { keywords: newKeywords },
        agent: { prompt: { prompt: spokenPrompt, built_in_tools: builtIn } },
      },
      platform_settings: { data_collection: dc },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log(`PATCH OK — end_call description set; name fields updated: ${updatedFields}/${NAME_FIELDS.length}; keyword ${keywordAdded ? "added" : "already present"} (${newKeywords.length} total)`);
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-endcall failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
