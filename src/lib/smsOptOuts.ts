/**
 * SMS opt-out register (review pass 19, 2026-09-19, finding 14).
 *
 * A recipient replying STOP is a legal and carrier-level block on the
 * number: Twilio refuses every later message to it (error 21610) until
 * they reply START. Before this, the platform had no idea it happened —
 * each later lead text failed one at a time. Now:
 *   - /webhooks/twilio-sms-inbound records STOP-family keywords here
 *     (and START-family ones lift them) and texts the operator once.
 *   - The notification sender checks this table BEFORE calling the
 *     provider and fails an opted-out row immediately with a plain
 *     reason (plus the usual operator alert), never burning a Twilio
 *     call on a number that will refuse it.
 *   - A 21610 from Twilio on a send records the opt-out too, so the
 *     register is right even if the reply never reached the webhook.
 *
 * Keyword sets are Twilio's documented defaults (matched against the
 * WHOLE message, trimmed, case-insensitive, trailing punctuation
 * ignored — Twilio applies the same rule before it blocks the number).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";

export const OPT_OUT_KEYWORDS: ReadonlySet<string> = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit"]);
export const OPT_IN_KEYWORDS: ReadonlySet<string> = new Set(["start", "yes", "unstop"]);

export type OptOutKeywordClass = "opt_out" | "opt_in" | null;

export function classifyOptOutKeyword(body: string | null | undefined): OptOutKeywordClass {
  if (typeof body !== "string") return null;
  const word = body.trim().toLowerCase().replace(/[.!?,;:\s]+$/u, "");
  if (OPT_OUT_KEYWORDS.has(word)) return "opt_out";
  if (OPT_IN_KEYWORDS.has(word)) return "opt_in";
  return null;
}

export type OptOutSource = "inbound_stop" | "provider_21610" | "operator";

// { optedOut } when the register could be read; { error } when it could
// not — the caller decides (the sender proceeds and logs: an unreadable
// register must not silently block every lead text).
export async function isSmsRecipientOptedOut(
  supabase: SupabaseClient<Database>,
  phone: string
): Promise<{ optedOut: boolean } | { error: string }> {
  const { data, error } = await supabase.from("sms_opt_outs").select("revoked_at").eq("phone", phone).maybeSingle();
  if (error) return { error: error.message };
  return { optedOut: data !== null && data.revoked_at === null };
}

export async function recordSmsOptOut(
  supabase: SupabaseClient<Database>,
  args: { phone: string; source: OptOutSource; keyword: string | null; now?: Date }
): Promise<{ ok: true } | { ok: false; error: string }> {
  const nowIso = (args.now ?? new Date()).toISOString();
  const { error } = await supabase
    .from("sms_opt_outs")
    .upsert(
      { phone: args.phone, opted_out_at: nowIso, source: args.source, last_keyword: args.keyword, revoked_at: null, updated_at: nowIso },
      { onConflict: "phone" }
    );
  return error ? { ok: false, error: error.message } : { ok: true };
}

export async function revokeSmsOptOut(
  supabase: SupabaseClient<Database>,
  args: { phone: string; keyword: string | null; now?: Date }
): Promise<{ ok: true; existed: boolean } | { ok: false; error: string }> {
  const nowIso = (args.now ?? new Date()).toISOString();
  const { data, error } = await supabase
    .from("sms_opt_outs")
    .update({ revoked_at: nowIso, last_keyword: args.keyword, updated_at: nowIso })
    .eq("phone", args.phone)
    .select("phone");
  if (error) return { ok: false, error: error.message };
  return { ok: true, existed: (data ?? []).length > 0 };
}
