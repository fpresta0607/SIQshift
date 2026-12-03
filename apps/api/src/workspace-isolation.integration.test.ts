import { randomUUID } from "node:crypto";

import {
  createDisposableTestDatabase,
  runMigrations,
  type DatabaseConnection,
  type DisposableTestDatabase,
} from "@siqshift/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "./app.js";
import {
  DrizzleAccountStore,
  DrizzleActivitySegmentRepository,
  DrizzleAgentRepository,
  DrizzleAgentSessionRepository,
  DrizzleAgentUsageRepository,
  DrizzleDeviceRepository,
  DrizzlePathMappingRepository,
  DrizzlePictureRepository,
  DrizzleProjectRepository,
  DrizzleReportRepository,
  DrizzleSessionRepository,
  DrizzleShiftCommitRepository,
  DrizzleUserDailyRollupRepository,
  DrizzleViewPreferencesRepository,
} from "./drizzle-repositories.js";
import { parseEnv } from "./env.js";
import { unknownSessionReason } from "./services/shift-commits.js";
import { createTestAuth } from "./test-tokens.js";

// An empty TEST_DATABASE_URL in a .env means "not configured", not "connect to ''".
const databaseUrl = process.env.TEST_DATABASE_URL || undefined;
const integration = databaseUrl ? describe : describe.skip;
const integrationDescription = databaseUrl
  ? "workspace isolation on every route family"
  : "workspace isolation on every route family (skipped: TEST_DATABASE_URL is not set)";

const PNG_PICTURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const SHIFT_SOURCE = "claude_code";
const SHIFT_KEY = "workspace-isolation-shift";

interface Caller {
  id: string;
  authorization: string;
}

// Workspace A holds the data: its creator, an administrator, and a member who
// joined by invite code. The outsider created workspace B and administers it,
// so an administrator's rights are what fail to cross, not a member's.
integration(integrationDescription, () => {
  let disposable: DisposableTestDatabase | undefined;
  let database = undefined as unknown as DatabaseConnection;
  let app: ReturnType<typeof createApp>;
  const owner: Caller = { id: randomUUID(), authorization: "" };
  const member: Caller = { id: randomUUID(), authorization: "" };
  const outsider: Caller = { id: randomUUID(), authorization: "" };
  const workspace = { organizationId: "", name: "", inviteCode: "" };
  const seeded = {
    projectId: "",
    sessionId: "",
    mappingId: "",
    deviceId: randomUUID(),
    agentId: randomUUID(),
    agentSessionId: randomUUID(),
  };

  function send(caller: Caller, method: string, path: string, body?: unknown): Promise<Response> {
    return Promise.resolve(app.request(path, {
      method,
      headers: { authorization: caller.authorization, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  }

  async function okJson(caller: Caller, method: string, path: string, body?: unknown) {
    const response = await send(caller, method, path, body);
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
    return response.json();
  }

  async function expectNotFound(pending: Promise<Response>, message: string): Promise<void> {
    const response = await pending;
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found", message } });
  }

  beforeAll(async () => {
    if (!databaseUrl) return;
    disposable = await createDisposableTestDatabase(databaseUrl, "workspace_isolation");
    database = disposable.database;
    const config = parseEnv({
      DATABASE_URL: disposable.databaseUrl,
      AUTH_BASE_URL: "https://auth.siqshift.test/neondb/auth",
      NODE_ENV: "test",
    });
    await runMigrations(database);

    const auth = await createTestAuth(config, new Date());
    for (const [caller, name] of [[owner, "Isolation Owner"], [member, "Isolation Member"], [outsider, "Isolation Outsider"]] as const) {
      caller.authorization = await auth.bearer(caller.id, { email: `${caller.id}@siqshift.test`, name });
    }
    // The same composition server.ts runs in production.
    app = createApp({
      config,
      keys: auth.keys,
      accounts: new DrizzleAccountStore(database.db),
      projectRepository: new DrizzleProjectRepository(database.db),
      sessionRepository: new DrizzleSessionRepository(database.db),
      reportRepository: new DrizzleReportRepository(database.db),
      activitySegmentRepository: new DrizzleActivitySegmentRepository(database.db),
      deviceRepository: new DrizzleDeviceRepository(database.db),
      agentSessionRepository: new DrizzleAgentSessionRepository(database.db),
      agentRepository: new DrizzleAgentRepository(database.db),
      shiftCommitRepository: new DrizzleShiftCommitRepository(database.db),
      agentUsageRepository: new DrizzleAgentUsageRepository(database.db),
      pathMappingRepository: new DrizzlePathMappingRepository(database.db),
      viewPreferencesRepository: new DrizzleViewPreferencesRepository(database.db),
      pictureRepository: new DrizzlePictureRepository(database.db),
      userDailyRollupRepository: new DrizzleUserDailyRollupRepository(database.db),
    });

    workspace.organizationId = (await okJson(owner, "GET", "/me")).user.organizationId;
    seeded.projectId = (await okJson(owner, "POST", "/projects", { name: "Isolation Project" })).id;
    const { organization } = await okJson(owner, "GET", "/organization");
    workspace.name = organization.name;
    workspace.inviteCode = organization.inviteCode;
    const joined = await okJson(member, "POST", "/accounts", { inviteCode: workspace.inviteCode });
    expect(joined.user).toMatchObject({ organizationId: workspace.organizationId, role: "member" });
    const outsiderAccount = await okJson(outsider, "GET", "/me");
    expect(outsiderAccount.user.organizationId).not.toBe(workspace.organizationId);
    expect(outsiderAccount.user.role).toBe("admin");

    const startedAt = new Date(Date.now() - 120_000).toISOString();
    const stoppedAt = new Date(Date.now() - 60_000).toISOString();
    seeded.sessionId = (await okJson(owner, "POST", "/sessions", {
      clientId: randomUUID(),
      projectId: seeded.projectId,
      deviceId: seeded.deviceId,
      description: "Isolation work",
      startedAt,
    })).session.id;
    await okJson(owner, "POST", `/sessions/${seeded.sessionId}/stop`, { stoppedAt, idleSeconds: 0 });
    await okJson(owner, "POST", "/activity/segments", {
      segments: [{ clientId: randomUUID(), deviceId: seeded.deviceId, kind: "active", processName: "code.exe", startedAt, endedAt: stoppedAt }],
    });
    seeded.mappingId = (await okJson(owner, "POST", "/path-mappings", {
      pathPrefix: "C:/isolation/project",
      projectId: seeded.projectId,
    })).id;
    const picture = await app.request("/me/picture", {
      method: "PUT",
      headers: { authorization: owner.authorization, "content-type": "image/png" },
      body: PNG_PICTURE,
    });
    expect(picture.status).toBe(200);

    await database.client`
      insert into agents (id, organization_id, owner_user_id, project_id, source, name, status)
      values (${seeded.agentId}, ${workspace.organizationId}, ${owner.id}, null, ${SHIFT_SOURCE}, 'Isolation agent', 'anonymous')
    `;
    await database.client`
      insert into agent_sessions (id, organization_id, user_id, source, external_session_id, model, project_id, cwd, rule_id, agent_id, status, started_at, ended_at, last_event_at)
      values (${seeded.agentSessionId}, ${workspace.organizationId}, ${owner.id}, ${SHIFT_SOURCE}, ${SHIFT_KEY}, null, null, '/repo', null, ${seeded.agentId}, 'ended', ${startedAt}, ${stoppedAt}, ${stoppedAt})
    `;
  }, 60_000);

  afterAll(async () => {
    if (disposable === undefined) return;
    await disposable.cleanup();
  });

  it("answers /me and /organization with the caller's own workspace, and a rename stays there", async () => {
    const { organization } = await okJson(outsider, "GET", "/organization");
    expect(organization.id).not.toBe(workspace.organizationId);
    expect(organization.inviteCode).not.toBe(workspace.inviteCode);

    const renamed = await send(outsider, "PATCH", "/organization", { name: "Outsider Renamed" });
    expect(renamed.status).toBe(200);

    expect((await okJson(owner, "GET", "/organization")).organization.name).toBe(workspace.name);
  }, 60_000);

  it("refuses another workspace's project, to list, read, change or delete", async () => {
    const outsiderProjects = (await okJson(outsider, "GET", "/projects?includeArchived=true")).projects;
    expect(outsiderProjects.map((project: { id: string }) => project.id)).not.toContain(seeded.projectId);
    await expectNotFound(send(outsider, "GET", `/projects/${seeded.projectId}/usage`), "Project not found.");
    await expectNotFound(send(outsider, "PATCH", `/projects/${seeded.projectId}`, { name: "Taken" }), "Project not found.");
    await expectNotFound(send(outsider, "DELETE", `/projects/${seeded.projectId}`, { reassignTo: null }), "Project not found.");

    expect((await send(owner, "GET", `/projects/${seeded.projectId}/usage`)).status).toBe(200);
    const ownerProjects = (await okJson(owner, "GET", "/projects")).projects;
    expect(ownerProjects).toContainEqual(expect.objectContaining({ id: seeded.projectId, name: "Isolation Project" }));
  }, 60_000);

  it("refuses another workspace's path mappings, and its projects as a mapping target", async () => {
    const outsiderMappings = (await okJson(outsider, "GET", "/path-mappings")).mappings;
    expect(outsiderMappings.map((mapping: { id: string }) => mapping.id)).not.toContain(seeded.mappingId);
    await expectNotFound(send(outsider, "PATCH", `/path-mappings/${seeded.mappingId}`, { pathPrefix: "C:/taken" }), "Path mapping not found.");
    await expectNotFound(send(outsider, "DELETE", `/path-mappings/${seeded.mappingId}`), "Path mapping not found.");
    await expectNotFound(send(outsider, "POST", "/path-mappings", { pathPrefix: "C:/outsider", projectId: seeded.projectId }), "Project not found.");

    const ownerMappings = (await okJson(owner, "GET", "/path-mappings")).mappings;
    expect(ownerMappings).toContainEqual(expect.objectContaining({ id: seeded.mappingId }));
  }, 60_000);

  it("refuses another workspace's sessions and its projects as a place to record time", async () => {
    const stop = { stoppedAt: new Date().toISOString(), idleSeconds: 0 };
    await expectNotFound(send(outsider, "POST", `/sessions/${seeded.sessionId}/stop`, stop), "Session not found.");
    await expectNotFound(send(outsider, "POST", "/sessions", {
      clientId: randomUUID(),
      projectId: seeded.projectId,
      deviceId: randomUUID(),
    }), "Project not found.");
    const observedClientId = randomUUID();
    const observed = await okJson(outsider, "POST", "/sessions/observed", {
      sessions: [{
        clientId: observedClientId,
        projectId: seeded.projectId,
        attribution: "default",
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        stoppedAt: new Date(Date.now() - 60_000).toISOString(),
        idleSeconds: 0,
      }],
    });
    expect(observed.rejected).toEqual([{ clientId: observedClientId, reason: "Project not found." }]);

    expect((await send(owner, "POST", `/sessions/${seeded.sessionId}/stop`, stop)).status).toBe(200);
  }, 60_000);

  it("refuses another workspace's projects and people as report filters, and leaves them out of its own reports", async () => {
    await expectNotFound(send(outsider, "GET", `/reports?projectId=${seeded.projectId}`), "Project not found.");
    await expectNotFound(send(outsider, "GET", `/reports?userId=${owner.id}`), "User not found.");
    await expectNotFound(send(outsider, "GET", `/reports/export.csv?projectId=${seeded.projectId}`), "Project not found.");
    await expectNotFound(send(outsider, "GET", `/me/stats?userId=${owner.id}`), "User not found.");
    for (const path of ["/reports", "/reports/leaderboard", "/reports/workspace", "/reports/export.csv"]) {
      const response = await send(outsider, "GET", path);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(owner.id);
      expect(text).not.toContain(seeded.projectId);
      expect(text).not.toContain("Isolation work");
    }

    const ownerReport = await okJson(owner, "GET", `/reports?projectId=${seeded.projectId}`);
    expect(ownerReport.rows).toContainEqual(expect.objectContaining({ description: "Isolation work" }));
    expect((await send(owner, "GET", `/me/stats?userId=${owner.id}`)).status).toBe(200);
  }, 60_000);

  it("shows nobody another workspace's devices, and only an administrator a teammate's", async () => {
    expect(await okJson(outsider, "GET", `/devices?userId=${owner.id}`)).toEqual({ devices: [] });
    expect((await send(member, "GET", `/devices?userId=${owner.id}`)).status).toBe(403);

    const ownerDevices = (await okJson(owner, "GET", "/devices")).devices;
    expect(ownerDevices.map((device: { id: string }) => device.id)).toContain(seeded.deviceId);
  }, 60_000);

  it("serves a member's picture to teammates only", async () => {
    await expectNotFound(send(outsider, "GET", `/users/${owner.id}/picture`), "Picture not found.");

    expect((await send(member, "GET", `/users/${owner.id}/picture`)).status).toBe(200);
  }, 60_000);

  it("refuses another workspace's project as a saved dashboard scope", async () => {
    await expectNotFound(send(outsider, "PUT", "/me/preferences", { scope: seeded.projectId }), "Project not found.");

    expect(await okJson(owner, "PUT", "/me/preferences", { scope: seeded.projectId })).toMatchObject({ scope: seeded.projectId });
  }, 60_000);

  it("refuses another workspace's agents, and leaves merging to administrators", async () => {
    const outsiderAgents = (await okJson(outsider, "GET", "/agents")).agents;
    expect(outsiderAgents.map((agent: { id: string }) => agent.id)).not.toContain(seeded.agentId);
    await expectNotFound(send(outsider, "PATCH", `/agents/${seeded.agentId}`, { name: "Taken" }), "Agent not found.");
    await expectNotFound(send(outsider, "POST", `/agents/${seeded.agentId}/merge`, { loserId: randomUUID() }), "Agent not found.");
    await expectNotFound(send(outsider, "GET", `/agents/${seeded.agentId}/paystub`), "Agent not found.");
    expect((await send(member, "POST", `/agents/${seeded.agentId}/merge`, { loserId: randomUUID() })).status).toBe(403);

    const ownerAgents = (await okJson(owner, "GET", "/agents")).agents;
    expect(ownerAgents).toContainEqual(expect.objectContaining({ id: seeded.agentId, name: "Isolation agent" }));
  }, 60_000);

  it("never matches an upload to another workspace's agent session", async () => {
    const occurredAt = new Date().toISOString();
    const commit = (clientId: string) => ({
      clientId,
      source: SHIFT_SOURCE,
      externalSessionId: SHIFT_KEY,
      repoRoot: "/repo",
      sha: "c".repeat(40),
      subject: "isolation commit",
      authoredAt: occurredAt,
      verification: "pending",
    });
    const usage = (clientId: string) => ({
      clientId,
      source: SHIFT_SOURCE,
      externalSessionId: SHIFT_KEY,
      bucketStartAt: occurredAt,
      sidechain: false,
      inputTokens: 1,
      outputTokens: 1,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
    const outsiderCommit = randomUUID();
    const outsiderUsage = randomUUID();

    expect(await okJson(outsider, "POST", "/shift-commits", { commits: [commit(outsiderCommit)] }))
      .toEqual({ accepted: 0, rejected: [{ clientId: outsiderCommit, reason: unknownSessionReason }] });
    expect(await okJson(outsider, "POST", "/agent-usage", { usage: [usage(outsiderUsage)] }))
      .toEqual({ accepted: 0, rejected: [{ clientId: outsiderUsage, reason: unknownSessionReason }] });
    await okJson(outsider, "POST", "/agent-sessions", {
      events: [{ source: SHIFT_SOURCE, externalSessionId: SHIFT_KEY, event: "heartbeat", occurredAt, cwd: "/repo" }],
    });

    const workspaceShifts = await database.client`
      select id, user_id, status from agent_sessions
      where organization_id = ${workspace.organizationId} and external_session_id = ${SHIFT_KEY}
    `;
    expect(workspaceShifts).toEqual([{ id: seeded.agentSessionId, user_id: owner.id, status: "ended" }]);
    // The same key resolves for the shift's own member.
    const ownerUsage = await okJson(owner, "POST", "/agent-usage", { usage: [usage(randomUUID())] });
    expect(ownerUsage.rejected.map((rejection: { reason: string }) => rejection.reason)).not.toContain(unknownSessionReason);
  }, 60_000);

  it("leaves deleting projects and renaming the workspace to its administrators", async () => {
    expect((await send(member, "DELETE", `/projects/${seeded.projectId}`, { reassignTo: null })).status).toBe(403);
    expect((await send(member, "PATCH", "/organization", { name: "Member Renamed" })).status).toBe(403);

    expect((await okJson(owner, "GET", "/organization")).organization.name).toBe(workspace.name);
    expect((await okJson(owner, "GET", "/projects")).projects).toContainEqual(expect.objectContaining({ id: seeded.projectId }));
  }, 60_000);
});
