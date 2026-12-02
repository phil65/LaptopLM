import "server-only";

import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { anonymous } from "better-auth/plugins";

import { getDb, schema, type Db } from "@/lib/db";
import { authEnv, type AuthEnv } from "@/lib/env";
import { moveGuestData } from "@/lib/notebooks/link";

import { ALREADY_SIGNED_IN } from "./codes";
import { cookieOptions } from "./cookies";

const HOUR = 60 * 60;

// GitHub's tokens are only needed during the callback (Better Auth reads the profile
// with them in memory); the app never calls GitHub afterwards, so they aren't stored
// (security review M7, AUTH I-3). Also when a sign-in updates the account.
const NO_TOKENS = { accessToken: null, refreshToken: null, idToken: null };

// "Try as guest" from a stale /sign-in tab would replace a signed-in account's session
// with a new, empty guest. The anonymous plugin refuses guests only; this refuses the
// rest (a forged or expired cookie is no session and doesn't count).
const refuseGuestOverAccount = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== "/sign-in/anonymous") return;
  const session = await getSessionFromCtx(ctx, { disableRefresh: true });
  if (session && !session.user.isAnonymous) {
    throw new APIError("BAD_REQUEST", {
      code: ALREADY_SIGNED_IN,
      message: "Already signed in",
    });
  }
});

// The options as a function of their inputs: the app passes the validated environment and
// the shared pool, tests their own values (a low guest limit), the schema CLI a stand-in.
export function authOptions(env: AuthEnv, db: Db) {
  return {
    appName: "LaptopLM",
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(db, { provider: "pg", schema, transaction: true }),
    socialProviders: {
      github: {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
      },
    },
    rateLimit: {
      // Better Auth enables it only in production by default; dev and tests should behave
      // the same. In the database, so limits survive restarts and deploys.
      enabled: true,
      storage: "database",
      customRules: {
        "/sign-in/anonymous": { window: HOUR, max: env.GUEST_SIGNINS_PER_HOUR },
      },
    },
    hooks: { before: refuseGuestOverAccount },
    databaseHooks: {
      account: {
        // Merged into the row Better Auth writes.
        create: { before: async () => ({ data: NO_TOKENS }) },
        update: { before: async () => ({ data: NO_TOKENS }) },
      },
    },
    advanced: {
      // `__Host-` session cookies over HTTPS (./cookies.ts).
      ...cookieOptions(env.BETTER_AUTH_URL),
      ipAddress: {
        // Caddy sets it to the connecting address and drops a client's own value; the app
        // port is reachable only through Caddy. Better Auth trusts a single-address header
        // only (a list would need `trustedProxies`). Without one, `next start` fills in
        // the socket's address (localhost in development).
        ipAddressHeaders: ["x-forwarded-for"],
        // One budget per IPv6 /56, the usual delegation to one home connection: a client
        // there can pick any of its 256 /64s, and a free tunnel broker hands out a /48
        // (security review AUTH-3). Coarser (/48) would lump a carrier's customers.
        ipv6Subnet: 56,
      },
    },
    plugins: [
      anonymous({
        // A guest signing in (GitHub, a new or an existing account) keeps their
        // notebooks. Runs after the new user is committed and before the plugin deletes
        // the guest (the default, kept); if it throws, the sign-in fails and the guest
        // stays as they were.
        onLinkAccount: async ({ anonymousUser, newUser }) => {
          // The plugin calls this for these too, then keeps the guest: nothing to move.
          if (newUser.user.id === anonymousUser.user.id || newUser.user.isAnonymous)
            return;
          // On this instance's pool (tests pass their own), in a transaction of its own.
          await db.transaction((tx) =>
            moveGuestData(anonymousUser.user.id, newUser.user.id, tx),
          );
        },
      }),
      // Last, as Better Auth asks: it copies the Set-Cookie headers of calls made in
      // server actions into Next's cookie store.
      nextCookies(),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(env: AuthEnv, db: Db) {
  return betterAuth(authOptions(env, db));
}

export type Auth = ReturnType<typeof createAuth>;

// On globalThis like the db pool: `next dev` re-evaluates modules on every change.
const cache = globalThis as typeof globalThis & { laptoplmAuth?: Auth };

// Created on first use, so importing this module reads no environment and opens no pool
// (`next build`, unit tests).
export function getAuth(): Auth {
  cache.laptoplmAuth ??= createAuth(authEnv(), getDb());
  return cache.laptoplmAuth;
}
