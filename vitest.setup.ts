// Runs once per test file, before that file's own imports are evaluated.
//
// Loads the real .env file (same as scripts/verify-rls.ts and
// scripts/drain-recording-deletions.ts) rather than fabricating a fake
// environment: config.ts cross-checks its FAQ_ANSWER_* env vars against
// agent/checkmate-group/system-prompt.md's actual Section 6 content and
// throws on any disagreement (by design — see config.ts's FAQ consistency
// check) — a fabricated/partial env would either fail that check or
// require duplicating the prompt file's current approved wording here,
// which would silently go stale the next time that file changes. Using the
// same .env the app itself runs on means these two can never drift apart
// for tests, the same way they can't for a real run.
//
// APP_MODE/ANSWER_MODE are the only two config.ts values with no fallback
// at all (throw immediately if unset) — defaulted here defensively in case
// a real .env is missing them (this project's own .env.example lists both
// as required), so tests fail with a clear assertion instead of an opaque
// config.ts startup error.
import "dotenv/config";

process.env.APP_MODE ??= "test";
process.env.ANSWER_MODE ??= "always";
