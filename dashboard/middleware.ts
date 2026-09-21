// Session refresh + auth gate. Every request: refresh the Supabase auth
// token if needed (writing refreshed cookies), and redirect signed-out
// visitors to /login for any page that isn't an auth page. This is UX
// routing only — data protection lives in RLS, which holds even if this
// middleware were deleted.
//
// Two-factor routing (security assessment 2026-09-21, #1): a signed-in
// visitor whose account has a verified factor but whose session has not
// proven it goes to /mfa; an account that belongs to more than one
// business and has no factor yet goes to enrollment. The DATA gate for
// those accounts is private.get_my_business_ids() (20260921110000),
// which returns nothing below AAL2 — so skipping this file gains an
// attacker an empty dashboard, not a full one.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./lib/publicConfig";
import { decideMfaRouting, type AssuranceLevel } from "./lib/mfa";
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login", "/signup", "/reset-password"];

export async function middleware(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          for (const { name, value } of cookiesToSet) {
            request.cookies.set(name, value);
          }
          response = NextResponse.next({ request });
          for (const { name, value, options } of cookiesToSet) {
            response.cookies.set(name, value, options);
          }
        },
      },
    }
  );

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PATHS.some((p) => path === p || path.startsWith(`${p}/`));

  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  if (user && (path === "/login" || path === "/signup")) {
    const url = request.nextUrl.clone();
    url.pathname = "/calls";
    url.search = "";
    return NextResponse.redirect(url);
  }

  if (user && !isPublic) {
    // Assurance level comes from the session JWT (`aal`, `amr`); the
    // requirement from the account's own membership count.
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    const currentLevel: AssuranceLevel = aal?.currentLevel === "aal2" ? "aal2" : "aal1";
    const nextLevel: AssuranceLevel = aal?.nextLevel === "aal2" ? "aal2" : "aal1";
    let required = false;
    if (currentLevel !== "aal2" && nextLevel !== "aal2") {
      const { data: requirement, error } = await supabase.rpc("my_mfa_requirement");
      // Fail SAFE for the visitor, not open for data: an unreadable
      // requirement routes nobody, and RLS still returns nothing to a
      // multi-business AAL1 session.
      if (!error) {
        const row = Array.isArray(requirement) ? requirement[0] : requirement;
        required = (row as { required?: boolean } | null | undefined)?.required === true;
      }
    }
    const routing = decideMfaRouting({ path, currentLevel, nextLevel, required });
    if (routing.action === "redirect") {
      const url = request.nextUrl.clone();
      const [pathname, search] = routing.to.split("?");
      url.pathname = pathname;
      url.search = search ? `?${search}` : "";
      return NextResponse.redirect(url);
    }
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
