// Public Supabase connection values — literal constants, deliberately.
//
// ⚠️ WHY HARDCODING IS SAFE *HERE AND ONLY HERE* — read before copying
// this pattern anywhere else:
//
// These two values are PUBLIC BY DESIGN. The anon ("publishable") key is
// already delivered to every anonymous visitor's browser in every page
// load — hardcoding it discloses nothing that isn't already public. It
// grants no data access by itself: every table the dashboard touches is
// protected by Row Level Security, and that protection is continuously
// proven against the live database by
// scripts/verify-dashboard-isolation.ts (82-assertion matrix: forged
// IDs, cross-tenant probes, write attempts, RPC calls — all denied).
//
// This pattern DOES NOT extend to real secrets. The service-role key,
// API keys, webhook secrets, SMTP credentials — anything that grants
// access by possession — must NEVER be hardcoded, here or anywhere:
// they live in env/secret stores only (see the backend's .env.example).
// The test that tells them apart: "would publishing this value on the
// homepage change anyone's access?" For these two constants the answer
// is no, because they are, effectively, already published.
//
// Why constants instead of env at all: the edge middleware reads config
// at runtime, and build-time env injection didn't reach it reliably —
// one deploy worked, the next took the whole site down
// (MIDDLEWARE_INVOCATION_FAILED, 2026-08-24). Constants make the
// deployment's behavior independent of hosting-platform env plumbing.
export const SUPABASE_URL = "https://unxlqssqoubhtvkdrsll.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_8w36FNQ6HPxHfTQBWawj8w_fLjMTR_a";
