// Server-side Supabase client — anon key + the visitor's auth cookies.
// RLS is the enforcement layer; this client never has more power than
// the signed-in user it represents.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "../publicConfig";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

export async function createSupabaseServerClient() {
  const cookieStore = await cookies();
  return createServerClient(
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            for (const { name, value, options } of cookiesToSet) {
              cookieStore.set(name, value, options);
            }
          } catch {
            // Called from a Server Component where cookies are read-only —
            // middleware handles the refresh persistence in that case.
          }
        },
      },
    }
  );
}
