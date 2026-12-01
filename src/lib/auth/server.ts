import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { anonymous } from "better-auth/plugins";

import { getDb, schema, type Db } from "@/lib/db";
import { authEnv, type AuthEnv } from "@/lib/env";

const HOUR = 60 * 60;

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
    advanced: {
      ipAddress: {
        // Caddy sets it to the connecting address and drops a client's own value; the app
        // port is reachable only through Caddy. Better Auth trusts a single-address header
        // only (a list would need `trustedProxies`). Without one, `next start` fills in
        // the socket's address (localhost in development).
        ipAddressHeaders: ["x-forwarded-for"],
        // One budget per IPv6 /64, the usual size of one customer's network: a client
        // there can pick any of its 2^64 addresses. (Better Auth's default too.)
        ipv6Subnet: 64,
      },
    },
    plugins: [
      // Task 0.5 adds `onLinkAccount`: it moves the guest's notebooks to the account they
      // sign in with, before the plugin deletes the anonymous user.
      anonymous(),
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
const cache = globalThis as typeof globalThis & { __laptoplmAuth?: Auth };

// Created on first use, so importing this module reads no environment and opens no pool
// (`next build`, unit tests).
export function getAuth(): Auth {
  cache.__laptoplmAuth ??= createAuth(authEnv(), getDb());
  return cache.__laptoplmAuth;
}
