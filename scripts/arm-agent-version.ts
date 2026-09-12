/**
 * Operator tool: arm the webhook approval gate on a specific agent
 * version — the manual remedy every agent script prints when its own
 * auto-arm is refused or fails (review pass 14, 2026-09-09).
 *
 * approved_agent_version_id is a SIGNED field now, so a raw SQL update
 * clears the business's approved-config signature (trigger) and
 * fail-closes it. This runs src/lib/armAgentVersion.ts instead: it
 * refuses unless the row's current signature is valid, then writes the
 * version and a fresh signature in one update.
 *
 * Run it only after `npm run verify:agent` shows the version's config
 * is what was approved — arming blesses the whole live config at that
 * version. Re-running it with the version that is already armed writes
 * nothing (review pass 15: writing the identical signature again would
 * trip the covered-change trigger and UNSIGN the business).
 *
 * Usage: npm run arm:agent-version -- <agent_id | kill-switch label> <version_id>
 * Requires SUPABASE_SERVICE_ROLE_KEY and APPROVED_CONFIG_HMAC_KEY.
 */

import "dotenv/config";
import { supabase } from "../src/lib/supabase";
import { getOperatorScriptHmacKey } from "../src/lib/approvedConfigSignature";
import { armApprovedAgentVersion, describeArmResult } from "../src/lib/armAgentVersion";
import { agentIdForKillSwitchLabel } from "../src/lib/agentLabels";

async function main(): Promise<void> {
  const target = process.argv[2]?.trim() ?? "";
  const versionId = process.argv[3]?.trim() ?? "";
  if (target === "" || versionId === "") {
    console.error("Usage: npm run arm:agent-version -- <agent_id | demo | sabrina> <agtvrsn_...>");
    process.exit(1);
  }
  const agentId = target.startsWith("agent_") ? target : agentIdForKillSwitchLabel(target);
  if (agentId === null) {
    console.error(`Unknown agent "${target}" — pass an agent_id or a label from src/lib/agentLabels.ts`);
    process.exit(1);
  }
  const hmacKey = getOperatorScriptHmacKey();
  const result = await armApprovedAgentVersion({ supabase, agentId, versionId, hmacKey });
  console.log(describeArmResult(result, agentId, versionId));
  console.log("NEXT: npm run verify:agent (must PASS for this business).");
}

main().catch((err) => {
  console.error("arm:agent-version failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
