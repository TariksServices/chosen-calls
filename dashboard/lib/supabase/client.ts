// Browser-side Supabase client — anon key only (see .env.example).
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "../publicConfig";
import { createBrowserClient } from "@supabase/ssr";

export function createSupabaseBrowserClient() {
  return createBrowserClient(
    SUPABASE_URL,
    SUPABASE_ANON_KEY
  );
}
