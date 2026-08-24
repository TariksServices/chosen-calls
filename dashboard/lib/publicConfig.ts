// Public Supabase connection values — literal constants, deliberately.
//
// Both values are PUBLIC BY DESIGN: they are shipped to every visitor's
// browser in every page load, and all data protection comes from RLS
// (proven live by scripts/verify-dashboard-isolation.ts). Hardcoding
// them removes the deployment's only runtime-env dependency, which took
// the site down once (Vercel MIDDLEWARE_INVOCATION_FAILED: the edge
// middleware read process.env at runtime, and build-time-only env
// injection didn't reach it reliably).
//
// THE SERVICE ROLE KEY MUST NEVER APPEAR IN THIS APP, constant or env.
export const SUPABASE_URL = "https://unxlqssqoubhtvkdrsll.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_8w36FNQ6HPxHfTQBWawj8w_fLjMTR_a";
