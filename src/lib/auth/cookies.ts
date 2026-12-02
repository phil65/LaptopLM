// The session cookie's names, for Better Auth's options (server.ts) and the proxy, which
// can't import those (the database). Not `server-only`: it holds names, no secrets.
//
// Over HTTPS Better Auth names its cookies `__Secure-…`, which still lets any other host
// under the parent domain set one for us with `Domain=` (cookie tossing: planting the
// attacker's guest session in a visitor's browser). A `__Host-` cookie can only come
// from this host (Secure, Path=/, no Domain). Better Auth has no option for that prefix
// and would put `__Secure-` in front of any name, so over HTTPS its own prefix is off
// and `secure` is set as an attribute instead (security review M7, AUTH-6). Over HTTP
// (development, the E2E server) the names stay plain: `better-auth.session_token`.
export const HOST_COOKIE_PREFIX = "__Host-better-auth";
export const SESSION_COOKIE = `${HOST_COOKIE_PREFIX}.session_token`;

// The name before AUTH-6 (deployed until December 2026). A session cookie under it is
// read under the current name, so a deploy doesn't sign everyone out (a guest would lose
// their notebooks): the proxy moves it for its routes and in the browser, the auth route
// for Better Auth (sign-out must revoke it, a guest's GitHub sign-in must find it). Until
// no session from before can be alive: sessions last 7 days from their last refresh,
// and none is refreshed under the old name after the deploy. After
// LEGACY_SESSION_COOKIE_UNTIL the move is off; then it can go. Until then a cookie
// tossed under the old name works as it did before AUTH-6.
export const LEGACY_SESSION_COOKIE = "__Secure-better-auth.session_token";
export const LEGACY_SESSION_COOKIE_UNTIL = Date.parse("2026-12-16T00:00:00Z");

/**
 * The Cookie header with the old session cookie's value also under the current name,
 * and that value as sent (URI-encoded); null when there's nothing to move: the current
 * one is there, the old one isn't or is there twice (one of them set by another host
 * with `Domain=`; which one is ours can't be told), or it's past the date.
 */
export function movedSessionCookie(
  cookieHeader: string | null,
  now: number = Date.now(),
): { header: string; value: string } | null {
  if (cookieHeader === null || now >= LEGACY_SESSION_COOKIE_UNTIL) return null;
  const pairs = cookieHeader.split(";").map((pair) => pair.trim());
  const values = (name: string) =>
    pairs
      .filter((pair) => pair.startsWith(`${name}=`))
      .map((pair) => pair.slice(name.length + 1));
  if (values(SESSION_COOKIE).length > 0) return null;
  const legacy = values(LEGACY_SESSION_COOKIE);
  if (legacy.length !== 1 || !legacy[0]) return null;
  // Appended, the others byte for byte (Better Auth reads only the current name).
  return { header: `${cookieHeader}; ${SESSION_COOKIE}=${legacy[0]}`, value: legacy[0] };
}

// Better Auth's default session lifetime (we don't change it): the moved cookie's Max-Age.
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export function cookieOptions(baseURL: string) {
  if (new URL(baseURL).protocol !== "https:") return {};
  return {
    useSecureCookies: false,
    cookiePrefix: HOST_COOKIE_PREFIX,
    defaultCookieAttributes: { secure: true },
  };
}
