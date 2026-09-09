/**
 * One-shot agent updater — Cal.com calendar booking (2026-09-04), ONE PATCH:
 *
 *   1. Ensures a workspace secret named `calcom_api_key` exists holding
 *      "Bearer <CALCOM_API_KEY>" (created from .env; never printed).
 *   2. Appends two webhook tools to the agent — get_available_slots
 *      (GET /v2/slots) and book_meeting (POST /v2/bookings) — leaving
 *      every existing tool untouched. Refuses if either name already
 *      exists (re-running is a config question, not an auto-overwrite).
 *   3. prompt.prompt <- the repo's spoken region (carries new Section
 *      4.9, the booking flow, including {{system__time_utc}}).
 *   4. RIDE-ALONG (ROADMAP "queued for the NEXT agent prompt patch"):
 *      buyer_area / buyer_budget / buyer_property_requirements
 *      data-collection descriptions gain a RENTAL RULE sentence so
 *      rental calls (category unclear) fill the three reused columns —
 *      the backend half shipped 2026-09-02 and is inert until this.
 *      Idempotent: skipped for a field that already carries the rule.
 *
 * PER-CLIENT SWAP POINTS (demo values today): EVENT_TYPE_ID and
 * TIME_ZONE below, plus the client's own Cal.com key in the secret.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key) and
 * CALCOM_API_KEY in .env. After a successful run: re-arm the gate on
 * the printed version, run verify:agent, delete the temp key.
 *
 * Usage: npm run update:agent-calcom
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
const SECRET_NAME = "calcom_api_key";
const EVENT_TYPE_ID = 6945225; // demo: Tarik's Cal.com "30 min meeting"
const TIME_ZONE = "America/New_York";

const BASE = "https://api.elevenlabs.io/v1/convai";

type SecretRef = { secret_id: string };

function buildTools(auth: SecretRef): unknown[] {
  const idDesc = `Always exactly ${EVENT_TYPE_ID} — never any other value.`;
  const tzDesc = `Always exactly ${TIME_ZONE} — never any other value.`;
  return [
    {
      type: "webhook",
      name: "get_available_slots",
      description:
        "Check open consultation times on the team's calendar for a day or a short range of days. " +
        "Use before offering any appointment time. Returns open slots keyed by date, in Eastern time.",
      api_schema: {
        url: "https://api.cal.com/v2/slots",
        method: "GET",
        query_params_schema: {
          properties: {
            start: { type: "string", description: "First day to check, format YYYY-MM-DD (Eastern)." },
            end: { type: "string", description: "Last day to check (inclusive), format YYYY-MM-DD." },
            eventTypeId: { type: "string", description: idDesc },
            timeZone: { type: "string", description: tzDesc },
          },
          required: ["start", "end", "eventTypeId", "timeZone"],
        },
        request_headers: {
          Authorization: auth,
          "cal-api-version": "2024-09-04",
        },
      },
    },
    {
      type: "webhook",
      name: "book_meeting",
      description:
        "Book a 30-minute phone consultation at a slot returned by get_available_slots. " +
        "Only call after the caller chose a specific open slot and confirmed their email at the read-back.",
      api_schema: {
        url: "https://api.cal.com/v2/bookings",
        method: "POST",
        request_body_schema: {
          type: "object",
          properties: {
            start: {
              type: "string",
              description:
                "The EXACT start string of the chosen slot as returned by get_available_slots — copy it verbatim, never construct a time yourself.",
            },
            eventTypeId: { type: "integer", description: idDesc },
            attendee: {
              type: "object",
              properties: {
                name: { type: "string", description: "Caller's name as given on the call." },
                email: { type: "string", description: "Caller's email, confirmed at the read-back." },
                timeZone: { type: "string", description: tzDesc },
              },
              required: ["name", "email", "timeZone"],
            },
          },
          required: ["start", "eventTypeId", "attendee"],
        },
        request_headers: {
          Authorization: auth,
          "cal-api-version": "2024-08-13",
        },
      },
    },
  ];
}

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  const calKey = process.env.CALCOM_API_KEY?.trim() ?? "";
  if (adminKey === "" || calKey === "") {
    console.error(
      "Need both ELEVENLABS_ADMIN_API_KEY (temp write key) and CALCOM_API_KEY in .env."
    );
    process.exit(1);
  }
  const headers = { "xi-api-key": adminKey, "Content-Type": "application/json" };

  // 1. Workspace secret: reuse by name, else create. Values are
  // write-only — an existing secret is trusted as-is.
  const secretsRes = await fetch(`${BASE}/secrets`, { headers });
  if (!secretsRes.ok) throw new Error(`secrets list failed: HTTP ${secretsRes.status}`);
  const secretsBody = (await secretsRes.json()) as { secrets?: Array<{ secret_id: string; name: string }> };
  let secretId = secretsBody.secrets?.find((s) => s.name === SECRET_NAME)?.secret_id;
  if (secretId === undefined) {
    const create = await fetch(`${BASE}/secrets`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "new", name: SECRET_NAME, value: `Bearer ${calKey}` }),
    });
    const created = (await create.json()) as { secret_id?: string; detail?: unknown };
    if (!create.ok || created.secret_id === undefined) {
      // NEVER serialize the error detail here — validation errors echo the
      // request body back, and the body contains the API key (learned the
      // hard way 2026-09-04: a missing-field error printed the key).
      throw new Error(
        `secret create failed: HTTP ${create.status} — response body deliberately NOT printed (it echoes the request, which contains the API key); compare the request shape against the current ElevenLabs secrets API docs`
      );
    }
    secretId = created.secret_id;
    console.log(`secret '${SECRET_NAME}' created`);
  } else {
    console.log(`secret '${SECRET_NAME}' already exists — reusing`);
  }

  // 2. Agent: append tools, refuse on name collision.
  const get = await fetch(`${BASE}/agents/${AGENT_ID}`, { headers: { "xi-api-key": adminKey } });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    conversation_config?: { agent?: { prompt?: { tools?: Array<{ name?: string }> } } };
    platform_settings?: { data_collection?: Record<string, { description?: string }> };
  };
  const existingTools = agent.conversation_config?.agent?.prompt?.tools ?? [];
  const collisions = existingTools
    .map((t) => t.name)
    .filter((n) => n === "get_available_slots" || n === "book_meeting");
  if (collisions.length > 0) {
    throw new Error(
      `agent already has tool(s) [${collisions.join(", ")}] — refusing to double-add; remove or rename first`
    );
  }
  const tools = [...existingTools, ...buildTools({ secret_id: secretId })];

  // 2b. Ride-along: RENTAL RULE sentences on the three reused columns.
  const RENTAL_RULES: Record<string, string> = {
    buyer_area:
      " RENTAL RULE: A rental inquiry (caller_category unclear under the renter rule) fills this field too — the area the caller wants to RENT in, same conventions.",
    buyer_budget:
      " RENTAL RULE: A rental inquiry (caller_category unclear under the renter rule) fills this field too — their monthly rent budget in the caller's own words (e.g. $2,000 a month), same conventions.",
    buyer_property_requirements:
      " RENTAL RULE: A rental inquiry (caller_category unclear under the renter rule) fills this field too — what they want to rent (bedrooms, type, must-haves), same conventions and same never-include-price-or-area exclusion.",
  };
  const dc = agent.platform_settings?.data_collection ?? {};
  const missing = Object.keys(RENTAL_RULES).filter((f) => dc[f] === undefined);
  if (missing.length > 0) {
    throw new Error(`data_collection is missing [${missing.join(", ")}] — refusing to PATCH a surprising field set`);
  }
  const dcEdits: string[] = [];
  for (const [field, rule] of Object.entries(RENTAL_RULES)) {
    const desc = dc[field].description ?? "";
    if (desc.includes("RENTAL RULE:")) continue; // idempotent
    dc[field].description = desc + rule;
    dcEdits.push(field);
  }

  // 3. Spoken prompt (throws on marker drift / empty region).
  const promptFile = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));
  if (!spokenPrompt.includes("4.9 Booking a consultation")) {
    throw new Error("spoken region is missing Section 4.9 — wrong file state, refusing to PATCH");
  }

  const patch = await fetch(`${BASE}/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      conversation_config: { agent: { prompt: { prompt: spokenPrompt, tools } } },
      platform_settings: { data_collection: dc },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 400)}`);

  // Read back and confirm both tools landed.
  const verify = await fetch(`${BASE}/agents/${AGENT_ID}`, { headers: { "xi-api-key": adminKey } });
  const after = (await verify.json()) as {
    conversation_config?: { agent?: { prompt?: { tools?: Array<{ name?: string }> } } };
  };
  const names = (after.conversation_config?.agent?.prompt?.tools ?? []).map((t) => t.name);
  const landed = names.includes("get_available_slots") && names.includes("book_meeting");
  if (!landed) throw new Error(`PATCH ok but tools missing on read-back — tools now: [${names.join(", ")}]`);

  console.log(
    `PATCH OK — prompt updated (Section 4.9), tools now: [${names.join(", ")}], rental-rule descriptions updated: [${dcEdits.join(", ")}]`
  );
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-calcom failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
