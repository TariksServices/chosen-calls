-- Checkmate AI Receptionist — businesses: disclosure-phrase/greeting check
--
-- Mirrors one specific rule from config.ts's existing global validation
-- (the identifiesAsAutomatedAssistant / callGreetingContainsDisclosurePhrase
-- check): if a business's identifies_as_automated_assistant is true, its
-- greeting must actually contain required_automated_disclosure_phrase
-- (case-insensitive substring), the same way CALL_GREETING and
-- IDENTIFIES_AS_AUTOMATED are required to agree today. A business claiming
-- to disclose automation while its spoken greeting doesn't is the one
-- config.ts consequence — a caller hears something the config claims never
-- happens — that's cheap and unambiguous to enforce exactly in SQL, unlike
-- the rest of config.ts's rules (see below).
--
-- Deliberately NOT replicating the rest of config.ts's validation suite
-- here (time zones, operating-hours direction/overnight consistency,
-- notification recipient phone/email format, the reverse disclosure-phrase
-- direction — greeting must NOT contain the phrase when
-- identifies_as_automated_assistant is false, FAQ content/fingerprint
-- rules, qualification-rule approval, recording/retention fingerprints
-- beyond what the multi-tenant foundation migration already checks, etc.).
-- That's real duplicated logic with real drift risk between two
-- independently-maintained copies of the same rules, and `businesses`
-- isn't the live runtime config source (config.ts's env vars still are)
-- until Phase 16 wires it up as such — see PILOT_CONFIG.md's "Known
-- limitation: businesses table validation is intentionally partial" note
-- for the full list of what's deferred and why.
--
-- The trim(...) <> '' clause is not defensive filler: required_automated_
-- disclosure_phrase is NOT NULL (so NULL was never actually reachable
-- here), but an empty or whitespace-only value is — and Postgres's
-- position(substring in string) returns 1 (found) for an empty substring
-- against ANY string, including an empty one. Without this clause, setting
-- required_automated_disclosure_phrase to '' would make the substring
-- check pass unconditionally regardless of what greeting actually says —
-- silently defeating the entire constraint, not failing loudly the way an
-- accidentally-blank required field should.

alter table businesses
  add constraint businesses_disclosure_phrase_in_greeting
  check (
    not identifies_as_automated_assistant
    or (
      trim(required_automated_disclosure_phrase) <> ''
      and position(lower(required_automated_disclosure_phrase) in lower(greeting)) > 0
    )
  );
