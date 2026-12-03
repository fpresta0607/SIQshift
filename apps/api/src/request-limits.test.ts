import type { JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import type { AccountStore, AuthenticatedUser } from "./auth.js";
import { createApp } from "./app.js";
import { AppError } from "./errors.js";
import { parseEnv, type AppConfig } from "./env.js";
import { ACCOUNT_REQUEST_LIMIT, INVITE_ATTEMPT_LIMIT } from "./request-limits.js";
import { createTestAuth } from "./test-tokens.js";

const ORGANIZATION_ID = "0e59dfd6-3d1f-4795-9420-3ab65f0df843";
const FIRST_USER_ID = "e1c7e513-b094-4d4c-ae55-21790ae019a4";
const SECOND_USER_ID = "5b0f8f43-6a39-4d0c-9a0e-2f5f0c1d7b21";
const WRONG_INVITE_CODE = "ACDEF-GHJKM";

const config: AppConfig = parseEnv({
  DATABASE_URL: "postgres://siqshift:password@localhost:5432/siqshift",
  AUTH_BASE_URL: "https://auth.siqshift.test/neondb/auth",
  NODE_ENV: "test",
});

const start = new Date("2026-08-06T14:00:00.000Z");
let keys: JWTVerifyGetKey;
let bearerFor: (userId: string) => Promise<string>;

beforeAll(async () => {
  const auth = await createTestAuth(config, start);
  keys = auth.keys;
  bearerFor = (userId) => auth.bearer(userId);
});

function accountFor(userId: string): AuthenticatedUser {
  return { id: userId, email: "alex@example.com", name: "Alex Morgan", organizationId: ORGANIZATION_ID, role: "member", pictureVersion: null };
}

/** An app whose clock the test moves, over an account store that knows no invite code. */
function createLimitedApp() {
  let now = start;
  const wrongCode = new AppError("not_found", "That invite code does not match an organization.");
  const accounts: AccountStore = {
    resolve: async (identity, inviteCode) => {
      if (inviteCode !== undefined) throw wrongCode;
      return accountFor(identity.authUserId);
    },
    findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "CDEFG-HJKMN" }),
    previewOrganizationJoin: async () => {
      throw wrongCode;
    },
    joinOrganization: async () => {
      throw wrongCode;
    },
  };
  const app = createApp({ config, keys, accounts, clock: () => now });
  return {
    app,
    advance(milliseconds: number) {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

async function send(app: ReturnType<typeof createApp>, userId: string, path: string, init: RequestInit = {}): Promise<Response> {
  return app.request(`http://api.test${path}`, {
    ...init,
    headers: { authorization: await bearerFor(userId), "content-type": "application/json" },
  });
}

async function sendTimes(times: number, request: () => Response | Promise<Response>): Promise<number[]> {
  const statuses: number[] = [];
  for (let index = 0; index < times; index += 1) statuses.push((await request()).status);
  return statuses;
}

const INVITE_PATHS = ["/organization/join-preview", "/organization/join", "/accounts"] as const;
const INVITE_ATTEMPT: RequestInit = { method: "POST", body: JSON.stringify({ inviteCode: WRONG_INVITE_CODE }) };

describe("request limits", () => {
  it("refuses a signed-in account's requests past its limit and says when to retry", async () => {
    const { app } = createLimitedApp();

    const statuses = await sendTimes(ACCOUNT_REQUEST_LIMIT.maxRequests, () => send(app, FIRST_USER_ID, "/me"));
    const refused = await send(app, FIRST_USER_ID, "/me");

    expect(new Set(statuses)).toEqual(new Set([200]));
    expect(refused.status).toBe(429);
    await expect(refused.json()).resolves.toMatchObject({ error: { code: "rate_limited" } });
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(ACCOUNT_REQUEST_LIMIT.windowMs / 1_000);
    expect(refused.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("counts a request once on a route its authentication is registered on twice", async () => {
    const { app } = createLimitedApp();

    const statuses = await sendTimes(ACCOUNT_REQUEST_LIMIT.maxRequests, () => send(app, FIRST_USER_ID, "/organization"));

    expect(new Set(statuses)).toEqual(new Set([200]));
  });

  it("keeps each account's limit its own", async () => {
    const { app } = createLimitedApp();
    await sendTimes(ACCOUNT_REQUEST_LIMIT.maxRequests + 1, () => send(app, FIRST_USER_ID, "/me"));

    const other = await send(app, SECOND_USER_ID, "/me");

    expect(other.status).toBe(200);
  });

  it("lets an account back in once its window has passed", async () => {
    const { app, advance } = createLimitedApp();
    await sendTimes(ACCOUNT_REQUEST_LIMIT.maxRequests + 1, () => send(app, FIRST_USER_ID, "/me"));

    advance(ACCOUNT_REQUEST_LIMIT.windowMs);
    const later = await send(app, FIRST_USER_ID, "/me");

    expect(later.status).toBe(200);
  });

  it.each(INVITE_PATHS)("refuses invite code attempts on %s past the invite limit", async (path) => {
    const { app } = createLimitedApp();

    const statuses = await sendTimes(INVITE_ATTEMPT_LIMIT.maxRequests, () => send(app, FIRST_USER_ID, path, INVITE_ATTEMPT));
    const refused = await send(app, FIRST_USER_ID, path, INVITE_ATTEMPT);

    expect(new Set(statuses)).toEqual(new Set([404]));
    expect(refused.status).toBe(429);
    await expect(refused.json()).resolves.toMatchObject({ error: { code: "rate_limited" } });
  });

  it("shares one invite budget across every path that takes a code", async () => {
    const { app } = createLimitedApp();
    for (let attempt = 0; attempt < INVITE_ATTEMPT_LIMIT.maxRequests; attempt += 1) {
      await send(app, FIRST_USER_ID, INVITE_PATHS[attempt % INVITE_PATHS.length] ?? "/accounts", INVITE_ATTEMPT);
    }

    const refused = await send(app, FIRST_USER_ID, "/organization/join", INVITE_ATTEMPT);

    expect(refused.status).toBe(429);
  });

  it("leaves an account its ordinary requests once its invite attempts are spent", async () => {
    const { app } = createLimitedApp();
    await sendTimes(INVITE_ATTEMPT_LIMIT.maxRequests + 1, () => send(app, FIRST_USER_ID, "/organization/join", INVITE_ATTEMPT));

    const me = await send(app, FIRST_USER_ID, "/me");

    expect(me.status).toBe(200);
  });

  it("does not count a sign-up that carries no invite code against the invite limit", async () => {
    const { app } = createLimitedApp();

    const statuses = await sendTimes(INVITE_ATTEMPT_LIMIT.maxRequests + 1, () => send(app, FIRST_USER_ID, "/accounts", { method: "POST", body: "{}" }));

    expect(new Set(statuses)).toEqual(new Set([200]));
  });

  it("never limits the health check", async () => {
    const { app } = createLimitedApp();

    const statuses = await sendTimes(ACCOUNT_REQUEST_LIMIT.maxRequests + 1, () => app.request("http://api.test/health"));

    expect(new Set(statuses)).toEqual(new Set([200]));
  });
});
