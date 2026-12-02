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

// The name before AUTH-6 (deployed until December 2026). The proxy moves such a cookie to
// SESSION_COOKIE, so a deploy doesn't sign everyone out (a guest would lose their
// notebooks), until no session from before can be alive: Better Auth's sessions last 7
// days from their last refresh, and none is refreshed under the old name after the
// deploy. After LEGACY_SESSION_COOKIE_UNTIL the move is off; then it can go.
export const LEGACY_SESSION_COOKIE = "__Secure-better-auth.session_token";
export const LEGACY_SESSION_COOKIE_UNTIL = Date.parse("2026-12-16T00:00:00Z");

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
