import { NextResponse, type NextRequest } from "next/server";

/** Public hosts that should permanently redirect to the production portal. */
const ALTERNATE_HOSTS = new Set([
  "projects7.up.railway.app",
  "projects7.vedha.ae",
  "www.projects7.vedha.ae",
]);

/**
 * Keep admin and vendor on the production URL.
 * Invitation emails use WEB_ORIGIN; this middleware sends browsers that land on
 * old Railway / Vedha hosts to https://iktva.raa-controldeck.com.
 */
export function middleware(request: NextRequest) {
  const canonical = (process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
  let canonicalHost = "iktva.raa-controldeck.com";
  try {
    canonicalHost = new URL(canonical).host;
  } catch {
    // Keep the default production host.
  }

  const incoming = (request.headers.get("host") || "").split(":")[0].toLowerCase();
  if (!incoming || incoming === canonicalHost || !ALTERNATE_HOSTS.has(incoming)) {
    return NextResponse.next();
  }

  const target = request.nextUrl.clone();
  target.protocol = "https:";
  target.host = canonicalHost;
  target.port = "";
  return NextResponse.redirect(target, 308);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.png|api/v1).*)"],
};
