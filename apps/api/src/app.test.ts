import type { JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import type { AccountStore, AuthenticatedUser } from "./auth.js";
import { createApp } from "./app.js";
import { AppError } from "./errors.js";
import { parseEnv, type AppConfig } from "./env.js";
import { createTestAuth } from "./test-tokens.js";

const ids = {
  organization: "0e59dfd6-3d1f-4795-9420-3ab65f0df843",
  user: "e1c7e513-b094-4d4c-ae55-21790ae019a4",
};

const config: AppConfig = parseEnv({
  DATABASE_URL: "postgres://siqshift:password@localhost:5432/siqshift",
  AUTH_BASE_URL: "https://auth.siqshift.test/neondb/auth",
  CORS_ORIGINS: "https://desktop.siqshift.test,https://admin.siqshift.test",
  NODE_ENV: "test",
});

const account: AuthenticatedUser = {
  id: ids.user,
  email: "alex@example.com",
  name: "Alex Morgan",
  organizationId: ids.organization,
  role: "member",
  pictureVersion: null,
};

const now = new Date("2026-08-06T14:00:00.000Z");
let keys: JWTVerifyGetKey;
let bearer: () => Promise<string>;
let bearerFor: (userId: string) => Promise<string>;

beforeAll(async () => {
  const auth = await createTestAuth(config, now);
  keys = auth.keys;
  bearer = () => auth.bearer(ids.user);
  bearerFor = (userId) => auth.bearer(userId);
});

function createTestApp(
  options: {
    bodyLimitBytes?: number;
    accounts?: AccountStore;
    pendingMigrations?: () => Promise<readonly string[]>;
  } = {},
) {
  const resolved: string[] = [];
  const accounts: AccountStore = options.accounts ?? {
    resolve: async (identity) => {
      resolved.push(identity.authUserId);
      return account;
    },
    findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
    joinOrganization: async () => account,
  };
  const app = createApp({
    config,
    keys,
    accounts,
    ...(options.bodyLimitBytes === undefined ? {} : { bodyLimitBytes: options.bodyLimitBytes }),
    ...(options.pendingMigrations === undefined ? {} : { pendingMigrations: options.pendingMigrations }),
    clock: () => now,
  });

  return { app, resolved };
}

describe("API composition", () => {
  it("returns a JSON health response and request id without authentication", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/i);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("fails the health check while the database is behind the migrations this build carries", async () => {
    const { app } = createTestApp({ pendingMigrations: async () => ["0022_user_daily_rollups"] });

    const response = await app.request("http://api.test/health");

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      status: "schema_behind",
      pendingMigrations: ["0022_user_daily_rollups"],
    });
  });

  it("fails the health check, distinguishably, while the migration journal cannot be read", async () => {
    let reads = 0;
    const { app } = createTestApp({
      pendingMigrations: async () => {
        reads += 1;
        throw new Error("connection refused");
      },
    });

    const response = await app.request("http://api.test/health");

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ status: "schema_unknown" });
    await app.request("http://api.test/health");
    expect(reads).toBe(2);
  });

  it("recovers on a later poll once the journal becomes readable", async () => {
    let reads = 0;
    const { app } = createTestApp({
      pendingMigrations: async () => {
        reads += 1;
        if (reads === 1) throw new Error("connection refused");
        return [];
      },
    });

    expect((await app.request("http://api.test/health")).status).toBe(503);
    expect((await app.request("http://api.test/health")).status).toBe(200);
  });

  it("returns the signed-in account and provisions it through the account store", async () => {
    const { app, resolved } = createTestApp();

    const response = await app.request("http://api.test/me", { headers: { authorization: await bearer() } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ user: account });
    expect(resolved).toEqual([ids.user]);
  });

  it("rejects missing, malformed, and untrusted bearer tokens", async () => {
    const { app } = createTestApp();
    const request = (headers: Record<string, string>) => app.request("http://api.test/me", { headers });

    expect((await request({})).status).toBe(401);
    expect((await request({ authorization: "Basic abc" })).status).toBe(401);
    expect((await request({ authorization: "Bearer not.a.jwt" })).status).toBe(401);
    await expect((await request({})).json()).resolves.toEqual({
      error: { code: "unauthorized", message: "Authentication is required." },
    });
  });

  it("rejects request bodies larger than the configured limit", async () => {
    const { app } = createTestApp({ bodyLimitBytes: 32 });

    const response = await app.request("http://api.test/me", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify({ padding: "a body that is longer than the configured limit" }),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: { code: "validation_error", message: "Request body is too large." } });
  });

  it("allows configured CORS origins and handles preflight", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/me", {
      method: "OPTIONS",
      headers: { origin: "https://desktop.siqshift.test", "access-control-request-method": "GET" },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://desktop.siqshift.test");
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("lets a configured origin upload a picture through preflight", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/me/picture", {
      method: "OPTIONS",
      headers: {
        origin: "https://desktop.siqshift.test",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "authorization,content-type",
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://desktop.siqshift.test");
    expect(response.headers.get("access-control-allow-methods")?.split(",")).toEqual(expect.arrayContaining(["PUT", "DELETE"]));
    expect(response.headers.get("access-control-allow-headers")?.split(",")).toEqual(expect.arrayContaining(["authorization", "content-type"]));
  });

  it("does not grant CORS access to an unconfigured origin", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/health", { headers: { origin: "https://evil.example" } });

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("adds defensive security headers", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/health");

    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  });

  it.each(["/health%0A", "/me%0D", "/organization%E2%80%A8", "/%E2%80%A9"])(
    "runs every app-wide middleware for a path ending in an encoded line break (%s)",
    async (path) => {
      const { app } = createTestApp();

      const response = await app.request(`http://api.test${path}`, { headers: { origin: "https://desktop.siqshift.test" } });

      expect(response.status).toBe(404);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      expect(response.headers.get("access-control-allow-origin")).toBe("https://desktop.siqshift.test");
    },
  );

  it("returns a stable not-found error for unknown routes", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/nope");

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: { code: "not_found", message: "Route not found." } });
  });

  it("provisions a new account with a typed invite code, however it was typed", async () => {
    const seen: (string | undefined)[] = [];
    const { app } = createTestApp({
      accounts: {
        resolve: async (_identity, inviteCode) => { seen.push(inviteCode); return account; },
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async () => account,
      },
    });
    const authorization = await bearer();
    const post = (body: unknown) => app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify(body),
    });

    expect((await post({ inviteCode: "acdefghjkm" })).status).toBe(200);
    expect((await post({ inviteCode: "  ACDEF-GHJKM " })).status).toBe(200);
    expect((await post({})).status).toBe(200);

    // Every spelling normalizes to the same stored code; no code stays undefined.
    expect(seen).toEqual(["ACDEF-GHJKM", "ACDEF-GHJKM", undefined]);
  });

  it("passes a workspace name through provisioning", async () => {
    const seen: (string | undefined)[] = [];
    const { app } = createTestApp({
      accounts: {
        resolve: async (_identity, _inviteCode, workspaceName) => { seen.push(workspaceName); return account; },
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async () => account,
      },
    });
    const authorization = await bearer();
    const post = (body: unknown) => app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify(body),
    });

    expect((await post({ workspaceName: "Lumen Studio" })).status).toBe(200);
    expect((await post({})).status).toBe(200);
    expect((await post({ workspaceName: "  " })).status).toBe(400);

    expect(seen).toEqual(["Lumen Studio", undefined]);
  });

  it("rejects an invite code that could not be one", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify({ inviteCode: "nope" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "validation_error" } });
  });

  // Desktop builds up to 0.2.2 send `"inviteCode": null` when no code was
  // typed. Refusing it failed every such desktop sign-up after the sign-in
  // service had already made the account (issue 84).
  it("treats a null invite code as no code", async () => {
    // Arrange
    const seen: (string | undefined)[] = [];
    const { app } = createTestApp({
      accounts: {
        resolve: async (_identity, inviteCode) => { seen.push(inviteCode); return account; },
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async () => account,
      },
    });

    // Act
    const response = await app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify({ inviteCode: null }),
    });

    // Assert
    expect(response.status).toBe(200);
    expect(seen).toEqual([undefined]);
  });

  it.each([
    [{ inviteCode: 42 }, "The invite code must be text, or left out."],
    [{ workspaceName: "  " }, "A workspace name needs 1 to 80 characters."],
    [{ teamName: "Lumen Studio" }, "The server does not accept the field teamName."],
  ])("names what to fix in a provisioning body it refuses: %j", async (body, message) => {
    // Arrange
    const { app } = createTestApp();

    // Act
    const response = await app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify(body),
    });

    // Assert
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: "validation_error", message } });
  });

  it("does not create a personal organization while a coded sign-up is in flight", async () => {
    const codes: (string | undefined)[] = [];
    const { app } = createTestApp({
      accounts: {
        resolve: async (_identity, inviteCode) => { codes.push(inviteCode); return account; },
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async () => account,
      },
    });

    await app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify({ inviteCode: "ACDEF-GHJKM" }),
    });

    // Exactly one resolve, carrying the code. A second, code-less resolve from
    // the standard middleware would have already made a personal workspace.
    expect(codes).toEqual(["ACDEF-GHJKM"]);
  });

  it("requires a bearer token to provision an account", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/accounts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(401);
  });

  it("returns the organization with the invite code a member can share", async () => {
    const { app } = createTestApp();

    const response = await app.request("http://api.test/organization", { headers: { authorization: await bearer() } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      organization: { id: ids.organization, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" },
    });
  });

  it("does not expose an invite code without authentication", async () => {
    const { app } = createTestApp();

    expect((await app.request("http://api.test/organization")).status).toBe(401);
  });

  it("lets exactly one active legacy member claim the first administrator role", async () => {
    const secondUserId = "f1e7c513-b094-4d4c-ae55-21790ae019a4";
    const members = new Map<string, AuthenticatedUser>([
      [ids.user, account],
      [secondUserId, {
        id: secondUserId,
        email: "casey@example.com",
        name: "Casey",
        organizationId: ids.organization,
        role: "member",
        pictureVersion: null,
      }],
    ]);
    const audit: string[] = [];
    const accounts: AccountStore = {
      resolve: async (identity) => {
        const member = members.get(identity.authUserId);
        if (member === undefined) throw new Error("Unknown member");
        return member;
      },
      findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
      joinOrganization: async () => account,
      claimFirstAdmin: async (subject) => {
        const member = members.get(subject.userId);
        if (member === undefined || member.organizationId !== subject.organizationId) return { kind: "not_member" };
        if ([...members.values()].some((user) => user.organizationId === subject.organizationId && user.role === "admin")) {
          return { kind: "already_claimed" };
        }
        const claimed = { ...member, role: "admin" as const };
        members.set(member.id, claimed);
        audit.push(member.id);
        return { kind: "claimed", user: claimed };
      },
    };
    const { app } = createTestApp({ accounts });
    const [firstAuthorization, secondAuthorization] = await Promise.all([bearer(), bearerFor(secondUserId)]);
    const [first, second] = await Promise.all([
      app.request("http://api.test/organization/claim-admin", { method: "POST", headers: { authorization: firstAuthorization } }),
      app.request("http://api.test/organization/claim-admin", { method: "POST", headers: { authorization: secondAuthorization } }),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(audit).toHaveLength(1);
    const winner = first.status === 200 ? first : second;
    await expect(winner.json()).resolves.toMatchObject({ user: { role: "admin", organizationId: ids.organization } });

    const repeated = await app.request("http://api.test/organization/claim-admin", {
      method: "POST",
      headers: { authorization: await bearer() },
    });
    expect(repeated.status).toBe(409);
  });

  it("refuses a first-admin claim from a nonmember", async () => {
    const { app } = createTestApp({
      accounts: {
        resolve: async () => account,
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async () => account,
        claimFirstAdmin: async () => ({ kind: "not_member" }),
      },
    });

    const response = await app.request("http://api.test/organization/claim-admin", {
      method: "POST",
      headers: { authorization: await bearer() },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: { code: "forbidden", message: "Only an active workspace member can claim the first administrator role." },
    });
  });

  describe("renaming the workspace", () => {
    const inviteCode = "ACDEF-GHJKM";
    const renamingApp = (role: AuthenticatedUser["role"]) => {
      const organization = { id: ids.organization, name: "Alex Morgan's workspace", inviteCode };
      const accounts: AccountStore = {
        resolve: async () => ({ ...account, role }),
        findOrganization: async () => organization,
        joinOrganization: async () => account,
        renameOrganization: async (subject, name) => {
          if (subject.organizationId !== organization.id) return null;
          organization.name = name;
          return organization;
        },
      };
      return createTestApp({ accounts }).app;
    };
    const rename = async (app: ReturnType<typeof renamingApp>, body: string) => app.request("http://api.test/organization", {
      method: "PATCH",
      headers: { authorization: await bearer(), "content-type": "application/json" },
      body,
    });

    it("lets an administrator rename it, and answers with the trimmed name under the same id and code", async () => {
      // Arrange
      const app = renamingApp("admin");

      // Act
      const response = await rename(app, JSON.stringify({ name: "  Field Crew  " }));

      // Assert: trimmed as sign-up trims it; the code and the id stay.
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ organization: { id: ids.organization, name: "Field Crew", inviteCode } });
    });

    it("refuses a member who is not an administrator, and says why", async () => {
      // Arrange
      const app = renamingApp("member");

      // Act
      const response = await rename(app, JSON.stringify({ name: "Field Crew" }));

      // Assert
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: { code: "forbidden", message: "Only a workspace administrator can rename the workspace." },
      });
      const read = await app.request("http://api.test/organization", { headers: { authorization: await bearer() } });
      await expect(read.json()).resolves.toMatchObject({ organization: { name: "Alex Morgan's workspace" } });
    });

    it.each([
      ["an empty name", JSON.stringify({ name: "" })],
      ["a name of spaces only", JSON.stringify({ name: "   " })],
      ["a name of 81 characters", JSON.stringify({ name: "x".repeat(81) })],
      ["no name", JSON.stringify({})],
      ["a name that is not text", JSON.stringify({ name: 7 })],
    ])("refuses %s with the sign-up's rule", async (_case, body) => {
      // Arrange
      const app = renamingApp("admin");

      // Act
      const response = await rename(app, body);

      // Assert
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: { code: "validation_error", message: "A workspace name needs 1 to 80 characters." },
      });
    });

    it("takes a name of exactly 80 characters", async () => {
      // Arrange
      const app = renamingApp("admin");
      const name = "x".repeat(80);

      // Act
      const response = await rename(app, JSON.stringify({ name }));

      // Assert
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ organization: { name } });
    });

    it("refuses a body that is not JSON", async () => {
      // Arrange
      const app = renamingApp("admin");

      // Act
      const response = await rename(app, "{name");

      // Assert
      expect(response.status).toBe(400);
    });

    it("names a field it does not take, so a rename carries the name and nothing else", async () => {
      // Arrange
      const app = renamingApp("admin");

      // Act
      const response = await rename(app, JSON.stringify({ name: "Field Crew", inviteCode: "ZZZZZ-ZZZZZ" }));

      // Assert
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: { code: "validation_error", message: "The server does not accept the field inviteCode." },
      });
    });
  });

  it("moves an existing account into a workspace, however the code was typed", async () => {
    const seen: string[] = [];
    const { app } = createTestApp({
      accounts: {
        resolve: async () => account,
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async (_subject, code) => { seen.push(code); return account; },
      },
    });
    const authorization = await bearer();
    const join = (inviteCode: string) => app.request("http://api.test/organization/join", {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify({ inviteCode }),
    });

    expect((await join("acdefghjkm")).status).toBe(200);
    expect((await join(" ACDEF-GHJKM ")).status).toBe(200);

    expect(seen).toEqual(["ACDEF-GHJKM", "ACDEF-GHJKM"]);
  });

  it("surfaces a refusal to move an account that already recorded time", async () => {
    const { app } = createTestApp({
      accounts: {
        resolve: async () => account,
        findOrganization: async (id) => ({ id, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" }),
        joinOrganization: async () => {
          throw new AppError("conflict", "This account has already recorded time in its current workspace, so it cannot be moved.");
        },
      },
    });

    const response = await app.request("http://api.test/organization/join", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify({ inviteCode: "ACDEF-GHJKM" }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("already recorded time") },
    });
  });

  it("rejects a malformed join code and an unauthenticated join", async () => {
    const { app } = createTestApp();

    const malformed = await app.request("http://api.test/organization/join", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: await bearer() },
      body: JSON.stringify({ inviteCode: "nope" }),
    });
    const anonymous = await app.request("http://api.test/organization/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteCode: "ACDEF-GHJKM" }),
    });

    expect(malformed.status).toBe(400);
    expect(anonymous.status).toBe(401);
  });
});
