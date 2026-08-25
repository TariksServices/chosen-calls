/**
 * Operator sign-off: compute and store a business's approved-config
 * signature. THIS is the human approval step of the multi-tenant gate —
 * running it asserts "I have reviewed this row's security-critical
 * values and they are what the business approved."
 *
 * Prints every covered value first (contact values redacted to their
 * last two characters, same discipline as the old drift diagnostics),
 * then signs. Any later change to a covered field invalidates the
 * signature (verification + DB trigger), fail-closing that business
 * until this is run again.
 *
 * Usage: npm run approve:business -- <business_id>
 * Requires SUPABASE_SERVICE_ROLE_KEY and APPROVED_CONFIG_HMAC_KEY.
 */

import "dotenv/config";
import { supabase as admin } from "../src/lib/supabase";
import {
  APPROVED_CONFIG_SIGNED_FIELDS,
  SIGNED_BUSINESS_SELECT,
  computeApprovedConfigSignature,
  getApprovedConfigHmacKey,
  type SignedBusinessRow,
} from "../src/lib/approvedConfigSignature";

function redactLast2(value: string | null): string {
  if (value === null || value === "") return "(empty)";
  return `…${value.slice(-2)}`;
}

async function main(): Promise<void> {
  const businessId = process.argv[2]?.trim();
  if (!businessId || !/^[0-9a-f-]{36}$/i.test(businessId)) {
    console.error("Usage: npm run approve:business -- <business_id (uuid)>");
    process.exit(1);
  }
  const hmacKey = getApprovedConfigHmacKey();

  const { data, error } = await admin
    .from("businesses")
    .select(`${SIGNED_BUSINESS_SELECT}, name`)
    .eq("business_id", businessId);
  if (error || !data || data.length !== 1) {
    console.error(`Could not load business ${businessId}: ${error?.message ?? "not found"}`);
    process.exit(1);
  }
  const row = data[0] as unknown as SignedBusinessRow & { name: string };

  console.log(`Approving business ${row.business_id} ("${row.name}") with these values:`);
  for (const field of APPROVED_CONFIG_SIGNED_FIELDS) {
    const value = row[field];
    const shown =
      field === "notification_recipient_phone" || field === "notification_recipient_email"
        ? redactLast2(value as string | null)
        : Array.isArray(value)
          ? value.join(",")
          : String(value);
    console.log(`  ${field}: ${shown}`);
  }

  const signature = computeApprovedConfigSignature(row, hmacKey);
  // Signature and signed_at set in ONE update: the covered-change trigger
  // only clears the signature when a covered field changes WITHOUT a new
  // signature; this update changes no covered field, so it passes through.
  const { data: updated, error: updateError } = await admin
    .from("businesses")
    .update({ approved_config_signature: signature, approved_config_signed_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .select("approved_config_signed_at");
  if (updateError || !updated || updated.length !== 1) {
    console.error(`Failed to store signature: ${updateError?.message ?? "no row updated"}`);
    process.exit(1);
  }
  console.log(`SIGNED — approved_config_signed_at=${updated[0].approved_config_signed_at}`);
}

main().catch((err) => {
  console.error("approve:business failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
