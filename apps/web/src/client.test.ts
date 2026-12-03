import { deviceListResponseSchema, projectCreateRequestSchema, repositoryChoiceListResponseSchema } from "@siqshift/shared";
import { describe, expect, it, vi } from "vitest";

import { ClientError, createClient } from "./client.js";

const authBaseUrl = "https://auth.test/neondb/auth";
const apiBaseUrl = "https://api.test";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function clientWith(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(handler);
  return { client: createClient({ authBaseUrl, apiBaseUrl, fetch: fetchMock as unknown as typeof fetch }), fetchMock };
}

describe("web client", () => {
  it.each([
    { authBaseUrl: undefined, apiBaseUrl },
    { authBaseUrl, apiBaseUrl: undefined },
    { authBaseUrl: " ", apiBaseUrl },
    { authBaseUrl, apiBaseUrl: "" },
  ])("keeps the public page usable without account services: %j", async (config) => {
    const fetchMock = vi.fn();
    const client = createClient({ ...config, fetch: fetchMock });
    const credentials = { email: "alex@example.com", password: "long-enough-password" };

    await expect(client.restoreSession()).resolves.toBe(false);
    await expect(client.signIn(credentials)).rejects.toMatchObject({ kind: "transient" });
    await expect(client.signUp({ ...credentials, name: "Alex" })).rejects.toMatchObject({ kind: "transient" });
    await expect(client.organization()).rejects.toMatchObject({ kind: "transient" });
    expect(client.hasSession).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("signs in, then reaches the API with the token it was given", async () => {
    const { client, fetchMock } = clientWith(async (url) => {
      if (url.endsWith("/sign-in/email")) return jsonResponse({ token: "session" });
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt-1" });
      return jsonResponse({ organization: { id: "o", name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" } });
    });

    await client.signIn({ email: "alex@example.com", password: "long-enough-password" });
    await client.organization();

    const apiCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/organization"));
    expect((apiCall?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer jwt-1");
  });

  it("sends credentials to the auth host so its session cookie is set and read", async () => {
    const { client, fetchMock } = clientWith(async () => jsonResponse({ token: "jwt-1" }));

    await client.signIn({ email: "alex@example.com", password: "long-enough-password" });

    for (const [url, init] of fetchMock.mock.calls) {
      if (String(url).startsWith(authBaseUrl)) expect(init?.credentials).toBe("include");
    }
  });

  it("restores a live cookie session and serves API calls with the fresh token", async () => {
    const { client, fetchMock } = clientWith(async (url) => {
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt-restored" });
      return jsonResponse({ organization: { id: "o", name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" } });
    });

    expect(await client.restoreSession()).toBe(true);
    await client.organization();

    const apiCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/organization"));
    expect((apiCall?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer jwt-restored");
  });

  it("claims first admin with an authenticated POST to the claim-admin endpoint", async () => {
    const { client, fetchMock } = clientWith(async (url) => {
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt-1" });
      return jsonResponse({ user: { id: "u", role: "admin" } });
    });

    await client.claimAdmin();

    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/organization/claim-admin"));
    expect(call?.[1]?.method).toBe("POST");
    expect((call?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer jwt-1");
  });

  it("reports no session when the auth host rejects the cookie", async () => {
    const { client } = clientWith(async () => jsonResponse({}, 401));

    expect(await client.restoreSession()).toBe(false);
  });

  it("never sends the bearer token to the auth host", async () => {
    const { client, fetchMock } = clientWith(async (url) => {
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt-1" });
      return jsonResponse({ token: "session" });
    });

    await client.signIn({ email: "alex@example.com", password: "long-enough-password" });

    for (const [url, init] of fetchMock.mock.calls) {
      if (String(url).startsWith(authBaseUrl)) {
        expect((init?.headers as Record<string, string> | undefined)?.authorization).toBeUndefined();
      }
    }
  });

  it("refreshes an expired token once and retries rather than signing the user out", async () => {
    let tokensIssued = 0;
    let apiCalls = 0;
    const { client } = clientWith(async (url) => {
      if (url.endsWith("/sign-in/email")) return jsonResponse({ token: "session" });
      if (url.endsWith("/token")) {
        tokensIssued += 1;
        return jsonResponse({ token: `jwt-${tokensIssued}` });
      }
      apiCalls += 1;
      // The first API call sees an expired token; the retry succeeds.
      return apiCalls === 1 ? jsonResponse({}, 401) : jsonResponse({ members: [] });
    });

    await client.signIn({ email: "alex@example.com", password: "long-enough-password" });
    await expect(client.workspace()).resolves.toEqual({ members: [] });
    expect(tokensIssued).toBe(2);
    expect(apiCalls).toBe(2);
  });

  it("gives up as an auth error when the refreshed token is also rejected", async () => {
    const { client } = clientWith(async (url) => {
      if (url.endsWith("/sign-in/email")) return jsonResponse({ token: "session" });
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt" });
      return jsonResponse({}, 401);
    });

    await client.signIn({ email: "alex@example.com", password: "long-enough-password" });

    await expect(client.workspace()).rejects.toMatchObject({ kind: "auth" });
  });

  it("names a wrong password without leaking whether the account exists", async () => {
    const { client } = clientWith(async () => jsonResponse({ code: "INVALID_CREDENTIALS" }, 401));

    await expect(client.signIn({ email: "alex@example.com", password: "wrong" })).rejects.toMatchObject({
      kind: "auth",
      message: "Incorrect email or password.",
    });
  });

  it("blames the address, not the deploy, when the auth service rejects an email", async () => {
    // `<input type="email">` passes `nobody@localdomain` - the HTML grammar
    // wants an `@` and not a dot - and Neon Auth answers 400 INVALID_EMAIL.
    // Sharing the API's classifier put "This page and the server may be
    // running different versions. Reload, and tell an admin" on the sign-in
    // card for a typo the reader could see and fix.
    const { client } = clientWith(async () => jsonResponse({ code: "INVALID_EMAIL" }, 400));

    await expect(client.signIn({ email: "nobody@localdomain", password: "long-enough-password" }))
      .rejects.toMatchObject({ kind: "validation", message: "That does not look like an email address. Check it and try again." });
  });

  it("never tells a reader at the sign-in form that the page and the server disagree", async () => {
    // Every status the auth host can refuse with, none of which is this app's
    // contract with its own API and so none of which is a version skew.
    for (const status of [400, 401, 403, 422, 429, 500, 503]) {
      const { client } = clientWith(async () => jsonResponse({}, status));

      await expect(client.signIn({ email: "alex@example.com", password: "long-enough-password" }))
        .rejects.toMatchObject({ message: expect.not.stringContaining("different versions") });
    }
  });

  it("names a rate-limited sign-in as something waiting fixes", async () => {
    const { client } = clientWith(async () => jsonResponse({}, 429));

    await expect(client.signIn({ email: "alex@example.com", password: "long-enough-password" }))
      .rejects.toMatchObject({ kind: "transient", message: expect.stringContaining("Wait a minute") });
  });

  it("names the sign-up failures a person can act on", async () => {
    const { client } = clientWith(async () => jsonResponse({ code: "USER_ALREADY_EXISTS" }, 422));

    await expect(client.signUp({ email: "a@b.test", password: "long-enough", name: "Alex" }))
      .rejects.toMatchObject({ kind: "validation", message: expect.stringContaining("Sign in instead") });
  });

  it("provisions with the invite code before anything else creates a workspace", async () => {
    const calls: string[] = [];
    const { client } = clientWith(async (url) => {
      calls.push(new URL(String(url)).pathname);
      if (String(url).endsWith("/token")) return jsonResponse({ token: "jwt" });
      return jsonResponse({ user: { id: "u" } });
    });

    await client.signUp({ email: "a@b.test", password: "long-enough", name: "Alex", inviteCode: "ACDEF-GHJKM" });

    expect(calls).toEqual(["/neondb/auth/sign-up/email", "/neondb/auth/token", "/accounts"]);
  });

  it("reports an unreachable server as transient rather than as a sign-in problem", async () => {
    const { client } = clientWith(async () => {
      throw new TypeError("Failed to fetch");
    });

    await expect(client.signIn({ email: "a@b.test", password: "x" })).rejects.toMatchObject({ kind: "transient" });
  });

  it("trims trailing slashes so request paths never double up", async () => {
    const { fetchMock } = clientWith(async () => jsonResponse({ token: "jwt" }));
    const client = createClient({
      authBaseUrl: `${authBaseUrl}/`,
      apiBaseUrl: `${apiBaseUrl}/`,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.signIn({ email: "a@b.test", password: "x" });

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${authBaseUrl}/sign-in/email`);
  });

  it("ends the auth session with the content type the auth host demands", async () => {
    // Neon Auth answers 415 for anything but JSON, and this call is swallowed,
    // so a missing content type left the cookie alive and signed the person
    // back in on the next reload.
    const { client, fetchMock } = clientWith(async () => jsonResponse({}));

    await client.signOut();

    const signOutCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/sign-out"));
    expect((signOutCall?.[1]?.headers as Record<string, string> | undefined)?.["content-type"])
      .toBe("application/json");
  });

  it("sends a picked icon and color with one PATCH to the project and returns it", async () => {
    // Arrange
    const painted = { id: "p2", name: "Client", icon: "bolt", color: "#c6a1f4", createdAt: "2026-08-11T12:00:00.000Z", isArchived: false, isDefault: false };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse(painted)
    ));

    // Act
    const response = await client.updateProject("p2", { icon: "bolt", color: "#c6a1f4" });

    // Assert
    expect(response).toEqual(painted);
    const call = fetchMock.mock.calls.find(([url]) => String(url) === `${apiBaseUrl}/projects/p2`);
    expect(call?.[1]?.method).toBe("PATCH");
    expect(call?.[1]?.body).toBe(JSON.stringify({ icon: "bolt", color: "#c6a1f4" }));
  });

  it.each([
    ["a plain project", undefined, { name: "Admin" }],
    ["a project from a repository", "github.com/acme/web-shop", { name: "Admin", repoKey: "github.com/acme/web-shop" }],
  ])("creates %s with a body the API's create schema accepts", async (_case, repoKey, body) => {
    // Arrange
    const created = { id: "p9", name: "Admin", createdAt: "2026-08-12T12:00:00.000Z", isArchived: false, isDefault: false };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse(created, 201)
    ));

    // Act
    await client.createProject("Admin", repoKey);

    // Assert
    const call = fetchMock.mock.calls.find(([url]) => String(url) === `${apiBaseUrl}/projects`);
    expect(call?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual(body);
    expect(projectCreateRequestSchema.parse(body)).toEqual(body);
  });

  it("reads the New project box's repositories from /projects/repositories", async () => {
    const listed = { repositories: [{ repoKey: "github.com/acme/web-shop", name: "web-shop", remote: "github.com/acme/web-shop", repoRoot: "C:/dev/web-shop" }] };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse(listed)
    ));

    const response = await client.repositoryChoices();

    expect(repositoryChoiceListResponseSchema.parse(response)).toEqual(listed);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === `${apiBaseUrl}/projects/repositories`)).toBe(true);
  });

  it.each([
    [undefined, "/devices"],
    ["00000000-0000-4000-8000-000000000002", "/devices?userId=00000000-0000-4000-8000-000000000002"],
  ])("reads machines for %s from %s", async (userId, path) => {
    // Arrange
    const listed = { devices: [{ id: "00000000-0000-4000-8000-000000000801", appVersion: null, lastSeenAt: "2026-08-06T15:00:00.000Z" }] };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse(listed)
    ));

    // Act
    const response = await client.devices(userId);

    // Assert
    expect(deviceListResponseSchema.parse(response)).toEqual(listed);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === `${apiBaseUrl}${path}`)).toBe(true);
  });

  it("reports a teammate's machines the server refuses as an authorization failure", async () => {
    // Arrange
    const { client } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse({ error: { message: "Only an administrator can read a teammate's machines." } }, 403)
    ));

    // Act and assert
    await expect(client.devices("00000000-0000-4000-8000-000000000002")).rejects.toMatchObject({ kind: "auth" });
  });

  it("puts up the viewer's picture as raw bytes with one PUT and reads the new version back", async () => {
    // Arrange
    const me = { user: { id: "u2", email: "alex@example.com", name: "Alex", pictureVersion: "0123456789abcdef" } };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse(me)
    ));
    const bytes = new Uint8Array([0xff, 0xd8, 0xff]);

    // Act
    const response = await client.uploadPicture(bytes);

    // Assert
    expect(response).toEqual(me);
    const call = fetchMock.mock.calls.find(([url]) => String(url) === `${apiBaseUrl}/me/picture`);
    expect(call?.[1]?.method).toBe("PUT");
    expect(call?.[1]?.body).toBe(bytes);
    expect((call?.[1]?.headers as Record<string, string> | undefined)?.["content-type"]).toBe("image/jpeg");
  });

  it("takes the viewer's picture down with one DELETE", async () => {
    // Arrange
    const me = { user: { id: "u2", email: "alex@example.com", name: "Alex", pictureVersion: null } };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse(me)
    ));

    // Act
    const response = await client.removePicture();

    // Assert
    expect(response).toEqual(me);
    const call = fetchMock.mock.calls.find(([url]) => String(url) === `${apiBaseUrl}/me/picture`);
    expect(call?.[1]?.method).toBe("DELETE");
  });

  it("reads a member's picture bytes under the version their row named", async () => {
    // Arrange
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token")
        ? jsonResponse({ token: "jwt" })
        : new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "content-type": "image/jpeg" } })
    ));

    // Act
    const bytes = await client.memberPicture("riley", "0123456789abcdef");

    // Assert
    expect(bytes).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(`${apiBaseUrl}/users/riley/picture?v=0123456789abcdef`);
  });

  it("says so when a member's picture is not there", async () => {
    // Arrange
    const { client } = clientWith(async (url) => (
      url.endsWith("/token")
        ? jsonResponse({ token: "jwt" })
        : jsonResponse({ error: { code: "not_found", message: "Picture not found." } }, 404)
    ));

    // Act
    const read = client.memberPicture("u1", "0123456789abcdef");

    // Assert
    await expect(read).rejects.toMatchObject({ kind: "validation", message: "Picture not found." });
  });

  it("renames the workspace with one PATCH to /organization and returns the renamed workspace", async () => {
    // Arrange
    const renamed = { id: "00000000-0000-4000-8000-000000000001", name: "Field Crew", inviteCode: "ACDEF-GHJKM" };
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse({ organization: renamed })
    ));

    // Act
    const response = await client.renameOrganization("Field Crew");

    // Assert
    expect(response).toEqual({ organization: renamed });
    const call = fetchMock.mock.calls.find(([url]) => String(url) === `${apiBaseUrl}/organization`);
    expect(call?.[1]?.method).toBe("PATCH");
    expect(call?.[1]?.body).toBe(JSON.stringify({ name: "Field Crew" }));
    expect((call?.[1]?.headers as Record<string, string> | undefined)?.["content-type"]).toBe("application/json");
  });

  it("reads the team view from the API's workspace report, with the query as given", async () => {
    // Arrange
    const { client, fetchMock } = clientWith(async (url) => (
      url.endsWith("/token") ? jsonResponse({ token: "jwt" }) : jsonResponse({ members: [] })
    ));
    const query = "?fromAt=2026-07-13T05:00:00.000Z&toExclusiveAt=2026-08-12T05:00:00.000Z&scope=p1";

    // Act
    await client.workspace(query);

    // Assert: the route the API mounts at /reports/workspace.
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(`${apiBaseUrl}/reports/workspace${query}`);
  });

  it("says a refused request is a version mismatch, because no reader composed it", async () => {
    const { client } = clientWith(async (url) => {
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt" });
      return jsonResponse({ error: { code: "validation_error", message: "Invalid workspace report filters." } }, 400);
    });

    await expect(client.workspace("?fromAt=2026-07-13T05:00:00.000Z&toExclusiveAt=2026-08-12T05:00:00.000Z"))
      .rejects.toMatchObject({ kind: "validation", message: expect.stringContaining("different versions") });
  });

  it("is a ClientError so callers can branch on kind without parsing messages", async () => {
    const { client } = clientWith(async () => jsonResponse({}, 503));

    await expect(client.signIn({ email: "a@b.test", password: "x" })).rejects.toBeInstanceOf(ClientError);
  });

  it.each([
    { label: "a server that sends no state", sent: {}, expected: null },
    { label: "a session no event said anything for", sent: { state: null }, expected: null },
    { label: "a working session", sent: { state: "working" }, expected: "working" },
    { label: "a waiting session", sent: { state: "waiting" }, expected: "waiting" },
  ])("reads the live state of $label", async ({ sent, expected }) => {
    // Arrange
    const owner = { id: "00000000-0000-4000-8000-000000000001", name: "Avery Quinn" };
    const session = {
      id: "00000000-0000-4000-8000-000000000701",
      source: "claude",
      owner,
      model: null,
      startedAt: "2026-08-06T14:00:00.000Z",
      lastEventAt: "2026-08-06T14:59:00.000Z",
      repo: null,
      project: null,
      description: "Claude in no codebase recorded, running 59m",
      ...sent,
    };
    const { client } = clientWith(async (url) => {
      if (url.endsWith("/sign-in/email")) return jsonResponse({ token: "session" });
      if (url.endsWith("/token")) return jsonResponse({ token: "jwt-1" });
      return jsonResponse({ people: [{ owner, sessions: [session] }] });
    });
    await client.signIn({ email: "a@b.test", password: "long-enough-password" });

    // Act
    const live = await client.liveAgentSessions();

    // Assert
    expect(live.people[0]?.sessions[0]?.state).toBe(expected);
  });

  describe("password reset", () => {
    const resetCalls = (fetchMock: ReturnType<typeof clientWith>["fetchMock"]) => fetchMock.mock.calls;

    it("asks for a reset link with exactly the email and the page to come back to", async () => {
      // Arrange
      const { client, fetchMock } = clientWith(async () => jsonResponse({ status: true }));

      // Act
      await client.requestPasswordReset("alex@example.com", "https://app.example.com/reset-password");

      // Assert
      expect(resetCalls(fetchMock)).toHaveLength(1);
      const [url, init] = resetCalls(fetchMock)[0]!;
      expect(url).toBe(`${authBaseUrl}/request-password-reset`);
      expect(init?.method).toBe("POST");
      expect(init?.credentials).toBe("include");
      expect((init?.headers as Record<string, string>)["content-type"]).toBe("application/json");
      expect(JSON.parse(String(init?.body))).toEqual({
        email: "alex@example.com",
        redirectTo: "https://app.example.com/reset-password",
      });
    });

    it("sets a new password with exactly the new password and the token", async () => {
      // Arrange
      const { client, fetchMock } = clientWith(async () => jsonResponse({ status: true }));

      // Act
      await client.resetPassword({ token: "reset-token-1", newPassword: "a-new-long-password" });

      // Assert
      const [url, init] = resetCalls(fetchMock)[0]!;
      expect(url).toBe(`${authBaseUrl}/reset-password`);
      expect(init?.method).toBe("POST");
      expect(init?.credentials).toBe("include");
      expect((init?.headers as Record<string, string>)["content-type"]).toBe("application/json");
      expect(JSON.parse(String(init?.body))).toEqual({ newPassword: "a-new-long-password", token: "reset-token-1" });
    });

    it("sends neither the password nor the token anywhere but the auth host", async () => {
      // Arrange
      const { client, fetchMock } = clientWith(async () => jsonResponse({ status: true }));

      // Act
      await client.requestPasswordReset("alex@example.com", "https://app.example.com/reset-password");
      await client.resetPassword({ token: "reset-token-1", newPassword: "a-new-long-password" });

      // Assert
      for (const [url, init] of resetCalls(fetchMock)) {
        expect(String(url).startsWith(authBaseUrl)).toBe(true);
        expect((init?.headers as Record<string, string>).authorization).toBeUndefined();
      }
    });

    it("answers a request the same way whatever the account state", async () => {
      // Arrange
      const { client } = clientWith(async () => jsonResponse({ status: true }));

      // Act and Assert
      await expect(client.requestPasswordReset("known@example.com", "https://app.example.com/reset-password"))
        .resolves.toBeUndefined();
      await expect(client.requestPasswordReset("nobody@example.com", "https://app.example.com/reset-password"))
        .resolves.toBeUndefined();
    });

    it.each([
      {
        label: "a rate limit on the request",
        call: (client: ReturnType<typeof createClient>) => client.requestPasswordReset("alex@example.com", "https://app.example.com/reset-password"),
        status: 429,
        code: undefined,
        kind: "transient",
        message: "Too many attempts. Wait a minute and try again.",
      },
      {
        label: "a rate limit on the reset",
        call: (client: ReturnType<typeof createClient>) => client.resetPassword({ token: "t", newPassword: "a-new-long-password" }),
        status: 429,
        code: undefined,
        kind: "transient",
        message: "Too many attempts. Wait a minute and try again.",
      },
      {
        label: "an expired or used token",
        call: (client: ReturnType<typeof createClient>) => client.resetPassword({ token: "t", newPassword: "a-new-long-password" }),
        status: 400,
        code: "INVALID_TOKEN",
        kind: "auth",
        message: "This reset link has expired or was already used.",
      },
      {
        label: "a password that is too short",
        call: (client: ReturnType<typeof createClient>) => client.resetPassword({ token: "t", newPassword: "short" }),
        status: 400,
        code: "PASSWORD_TOO_SHORT",
        kind: "validation",
        message: "Choose a password of at least 8 characters.",
      },
      {
        label: "a password that is too long",
        call: (client: ReturnType<typeof createClient>) => client.resetPassword({ token: "t", newPassword: "x".repeat(200) }),
        status: 400,
        code: "PASSWORD_TOO_LONG",
        kind: "validation",
        message: "Choose a password of at most 128 characters.",
      },
    ])("reads $label as a $kind failure", async ({ call, status, code, kind, message }) => {
      // Arrange
      const { client } = clientWith(async () => jsonResponse(code === undefined ? {} : { code }, status));

      // Act
      const failure = await call(client).catch((error: unknown) => error);

      // Assert
      expect(failure).toBeInstanceOf(ClientError);
      expect(failure).toMatchObject({ kind, message });
    });

    it.each([
      { label: "the request", call: (client: ReturnType<typeof createClient>) => client.requestPasswordReset("alex@example.com", "https://app.example.com/reset-password") },
      { label: "the reset", call: (client: ReturnType<typeof createClient>) => client.resetPassword({ token: "t", newPassword: "a-new-long-password" }) },
    ])("says the service cannot be reached when $label never arrives", async ({ call }) => {
      // Arrange
      const { client } = clientWith(async () => {
        throw new TypeError("network down");
      });

      // Act and Assert
      await expect(call(client)).rejects.toMatchObject({ kind: "transient", message: "Cannot reach the sign-in service." });
    });

    it("refuses both calls without account services, sending nothing", async () => {
      // Arrange
      const fetchMock = vi.fn();
      const client = createClient({ authBaseUrl: undefined, apiBaseUrl, fetch: fetchMock });

      // Act and Assert
      await expect(client.requestPasswordReset("alex@example.com", "https://app.example.com/reset-password"))
        .rejects.toMatchObject({ kind: "transient" });
      await expect(client.resetPassword({ token: "t", newPassword: "a-new-long-password" }))
        .rejects.toMatchObject({ kind: "transient" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
