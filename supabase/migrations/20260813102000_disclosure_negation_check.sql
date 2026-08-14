-- Checkmate AI Receptionist — businesses: reject NEGATED disclosure
-- phrases in the greeting (audit #4, 2026-08-13 fifth pass).
--
-- The original constraint (20260805120000) was a case-insensitive
-- substring check, which "This is not an automated assistant" satisfied
-- while telling the caller the opposite of the truth — and a greeting
-- that denies automation additionally violates the product's hard rule
-- against claiming to be human. The replacement keeps the original
-- affirmative-presence rule and ADDS an always-on negation guard:
-- not/never/no/-n't followed by at most three filler words and then the
-- phrase fails the constraint regardless of the
-- identifies_as_automated_assistant boolean.
--
-- Same honest scope as src/lib/disclosure.ts (the application-side
-- mirror of this rule): a keyword guard catching the outright-
-- contradiction class mechanically — greeting MEANING remains human
-- review, bound by the readiness and legal fingerprints.

alter table businesses
  drop constraint businesses_disclosure_phrase_in_greeting;

alter table businesses
  add constraint businesses_disclosure_phrase_in_greeting
  check (
    (
      not identifies_as_automated_assistant
      or (
        trim(required_automated_disclosure_phrase) <> ''
        and position(lower(required_automated_disclosure_phrase) in lower(greeting)) > 0
      )
    )
    and (
      trim(required_automated_disclosure_phrase) = ''
      or greeting !~* (
        '(\mnot\M|\mnever\M|\mno\M|n[''’]t)(\s+\w+){0,3}\s+'
        || regexp_replace(required_automated_disclosure_phrase, '([.^$*+?()\[\]{}|\\])', '\\\1', 'g')
      )
    )
  );
