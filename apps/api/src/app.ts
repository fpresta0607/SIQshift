import {
  joinOrganizationRequestSchema,
  meResponseSchema,
  normalizeInviteCode,
  organizationResponseSchema,
  provisionAccountRequestSchema,
  renameOrganizationRequestSchema,
} from "@siqshift/shared";
import { bodyLimit } from "hono/body-limit";
import type { JWTVerifyGetKey } from "jose";
import { Hono, type Context, type MiddlewareHandler } from "hono";

import {
  verifyIdentity,
  type AccountStore,
  type AuthenticatedSubject,
  type AuthenticatedUser,
  type AuthIdentity,
} from "./auth.js";
import type { AppConfig } from "./env.js";
import { AppError, handleAppError, jsonError } from "./errors.js";
import { ACCOUNT_REQUEST_LIMIT, INVITE_ATTEMPT_LIMIT, createRequestLimiter, type RequestLimiter } from "./request-limits.js";
import type {
  ActivitySegmentRepository,
  AgentRepository,
  AgentSessionRepository,
  AgentUsageRepository,
  DeviceRepository,
  PathMappingRepository,
  PictureRepository,
  ProjectRepository,
  ReportRepository,
  SessionRepository,
  ShiftCommitRepository,
  UserDailyRollupRepository,
  ViewPreferencesRepository,
} from "./repositories.js";
import { createActivityRoutes } from "./routes/activity.js";
import { createAgentRoutes } from "./routes/agents.js";
import { createAgentSessionRoutes } from "./routes/agent-sessions.js";
import { createAgentUsageRoutes } from "./routes/agent-usage.js";
import { createDeviceRoutes } from "./routes/devices.js";
import { createMeStatsRoutes } from "./routes/me-stats.js";
import { createPathMappingRoutes } from "./routes/path-mappings.js";
import { createPictureRoutes } from "./routes/pictures.js";
import { createPreferencesRoutes } from "./routes/preferences.js";
import { createProjectRoutes } from "./routes/projects.js";
import { createReportRoutes } from "./routes/reports.js";
import { createSessionRoutes } from "./routes/sessions.js";
import { createShiftCommitRoutes } from "./routes/shift-commits.js";
import { createActivityService } from "./services/activity.js";
import { createAgentSessionService } from "./services/agent-sessions.js";
import { createAgentUsageService } from "./services/agent-usage.js";
import { createAgentService } from "./services/agents.js";
import { createPathMappingService } from "./services/path-mappings.js";
import { createReportService } from "./services/reports.js";
import { createRollupService, foldAfterUpload } from "./services/rollups.js";
import { createSessionService } from "./services/sessions.js";
import { createShiftCommitService } from "./services/shift-commits.js";

export interface AppVariables {
  authenticatedSubject: AuthenticatedSubject;
  authenticatedUser: AuthenticatedUser;
  authenticatedIdentity: AuthIdentity;
  requestId: string;
}

export type ApiEnvironment = { Variables: AppVariables };

export interface CreateAppDependencies {
  config: AppConfig;
  keys: JWTVerifyGetKey;
  accounts: AccountStore;
  clock?: () => Date;
  bodyLimitBytes?: number;
  projectRepository?: ProjectRepository;
  reportRepository?: ReportRepository;
  sessionRepository?: SessionRepository;
  activitySegmentRepository?: ActivitySegmentRepository;
  deviceRepository?: DeviceRepository;
  agentSessionRepository?: AgentSessionRepository;
  agentRepository?: AgentRepository;
  shiftCommitRepository?: ShiftCommitRepository;
  agentUsageRepository?: AgentUsageRepository;
  pathMappingRepository?: PathMappingRepository;
  viewPreferencesRepository?: ViewPreferencesRepository;
  pictureRepository?: PictureRepository;
  /**
   * The folded-day cache. Absent, every report reads its intervals live, which
   * is exactly what this API did before the table existed - slower, and correct.
   *
   * That is not the deployment story, because `server.ts` passes it
   * unconditionally and the board asks it what it holds on every unscoped
   * range: wired against a database that has not run `0022`, the leaderboard
   * answers 500. Which is why the migration goes first - see DEPLOY.md.
   */
  userDailyRollupRepository?: UserDailyRollupRepository;
  /**
   * The migrations this build carries that the database has not applied.
   *
   * `/health` is what Railway gates a deploy on, so answering it truthfully is
   * what turns "migrate first, then deploy" from a rule in DEPLOY.md into a
   * deploy that refuses to go live ahead of its schema. Absent - every test,
   * and any host that wires the app without a database - `/health` answers as
   * it always did.
   */
  pendingMigrations?: () => Promise<readonly string[]>;
}

function addSecurityHeaders(context: Context): void {
  context.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  context.header("referrer-policy", "no-referrer");
  context.header("x-content-type-options", "nosniff");
  context.header("x-frame-options", "DENY");
  context.header("cross-origin-resource-policy", "same-origin");
}

function createCorsMiddleware(config: AppConfig): MiddlewareHandler<ApiEnvironment> {
  return async (context, next) => {
    const origin = context.req.header("origin");
    const allowed = origin !== undefined && config.corsOrigins.includes(origin);
    if (origin !== undefined) {
      context.header("vary", "origin", { append: true });
    }
    if (allowed) {
      context.header("access-control-allow-origin", origin);
      context.header("access-control-allow-credentials", "true");
      context.header("access-control-expose-headers", "x-request-id");
    }
    if (context.req.method === "OPTIONS") {
      if (allowed) {
        context.header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
        context.header("access-control-allow-headers", "authorization,content-type");
        context.header("access-control-max-age", "600");
      }
      return context.body(null, 204);
    }
    await next();
  };
}

function parseAuthorizationHeader(header: string | undefined): string {
  const match = header === undefined ? null : /^Bearer ([^\s]+)$/i.exec(header);
  if (match?.[1] === undefined) {
    throw new AppError("unauthorized", "Authentication is required.");
  }
  return match[1];
}

/**
 * Verifies the token without touching the account, so a route can decide how the
 * account should be created. Everything else wants the middleware below.
 */
export function createIdentityMiddleware(
  dependencies: Pick<CreateAppDependencies, "config" | "keys">,
  clock: () => Date = () => new Date(),
  limitRequests?: RequestLimiter,
): MiddlewareHandler<ApiEnvironment> {
  return async (context, next) => {
    const token = parseAuthorizationHeader(context.req.header("authorization"));
    const identity = await verifyIdentity(token, dependencies.keys, dependencies.config, clock());
    limitRequests?.(context, identity.authUserId);
    context.set("authenticatedIdentity", identity);
    await next();
  };
}

export function createAuthenticationMiddleware(
  dependencies: Pick<CreateAppDependencies, "config" | "keys" | "accounts">,
  clock: () => Date = () => new Date(),
  limitRequests?: RequestLimiter,
): MiddlewareHandler<ApiEnvironment> {
  const identify = createIdentityMiddleware(dependencies, clock, limitRequests);
  return async (context, next) => {
    // A route group registers this on `/x` and on `/x/*`, and Hono runs both
    // for `/x` itself: one request is verified, resolved and counted once.
    if (context.get("authenticatedSubject") !== undefined) return next();
    return identify(context, async () => {
      const user = await dependencies.accounts.resolve(context.get("authenticatedIdentity"));
      context.set("authenticatedUser", user);
      context.set("authenticatedSubject", { userId: user.id, organizationId: user.organizationId, role: user.role });
      await next();
    });
  };
}

export function getAuthenticatedSubject(context: Context<ApiEnvironment>): AuthenticatedSubject {
  const subject = context.get("authenticatedSubject");
  if (subject === undefined) {
    throw new AppError("unauthorized", "Authentication is required.");
  }
  return subject;
}

export function createApp(dependencies: CreateAppDependencies): Hono<ApiEnvironment> {
  const app = new Hono<ApiEnvironment>();
  const clock = dependencies.clock ?? (() => new Date());
  // One budget per signed-in account across every route, and a far smaller
  // one for invite codes, since a code is all it takes to join a workspace.
  const limitAccountRequests = createRequestLimiter(ACCOUNT_REQUEST_LIMIT, clock);
  const limitInviteAttempts = createRequestLimiter(INVITE_ATTEMPT_LIMIT, clock);
  const countInviteAttempt = (context: Context<ApiEnvironment>): void =>
    limitInviteAttempts(context, context.get("authenticatedIdentity").authUserId);
  const authenticate = createAuthenticationMiddleware(dependencies, clock, limitAccountRequests);
  const bodyLimitBytes = dependencies.bodyLimitBytes ?? 1_048_576;

  app.onError(handleAppError);
  app.notFound((context) => jsonError(context, new AppError("not_found", "Route not found.")));
  app.use("*", async (context, next) => {
    const requestId = crypto.randomUUID();
    context.set("requestId", requestId);
    context.header("x-request-id", requestId);
    addSecurityHeaders(context);
    await next();
  });
  app.use("*", createCorsMiddleware(dependencies.config));
  app.use("*", bodyLimit({
    maxSize: bodyLimitBytes,
    onError: (context) => jsonError(context, new AppError("validation_error", "Request body is too large."), 413),
  }));

  app.get("/health", async (context) => {
    const readPendingMigrations = dependencies.pendingMigrations;
    if (readPendingMigrations === undefined) return context.json({ status: "ok" });
    let pending: readonly string[];
    try {
      pending = await readPendingMigrations();
    } catch (error: unknown) {
      // A journal this cannot read is not proof of drift, but it is not proof
      // of anything else either, and this check exists to gate a deploy. The
      // only consumer is Railway's health check on a new deployment: failing
      // it leaves the previous build serving rather than switching traffic to
      // one whose schema nobody could verify, and Railway keeps polling inside
      // its timeout, so a momentary blip still passes on a later poll.
      // `schema_unknown` is the answer that separates "you forgot the
      // migration" from "the database was unreachable".
      console.error("siqshift-api: could not read the migration journal", error);
      return context.json({ status: "schema_unknown" }, 503);
    }
    if (pending.length > 0) {
      return context.json({ status: "schema_behind", pendingMigrations: [...pending] }, 503);
    }
    return context.json({ status: "ok" });
  });

  app.use("/me", authenticate);
  app.get("/me", (context) => context.json(meResponseSchema.parse({ user: context.get("authenticatedUser") })));

  // Sent once after sign-up. Identity-only auth, because the invite code in the
  // body decides which organization this account is about to land in.
  app.use("/accounts", createIdentityMiddleware(dependencies, clock, limitAccountRequests));
  app.post("/accounts", async (context) => {
    let body: unknown = {};
    try {
      const raw = await context.req.text();
      body = raw.length === 0 ? {} : JSON.parse(raw);
    } catch {
      throw new AppError("validation_error", "The request body is not valid JSON.");
    }
    const input = provisionAccountRequestSchema.safeParse(body);
    if (!input.success) {
      // The app shows this sentence as it is, so it names what to fix.
      const [issue] = input.error.issues;
      let message = "The request body must be a JSON object.";
      if (issue?.code === "unrecognized_keys") message = `The server does not accept the field ${issue.keys.join(", ")}.`;
      else if (issue?.path[0] === "inviteCode") message = "The invite code must be text, or left out.";
      else if (issue?.path[0] === "workspaceName") message = "A workspace name needs 1 to 80 characters.";
      throw new AppError("validation_error", message);
    }

    let inviteCode: string | undefined;
    if (input.data.inviteCode !== undefined && input.data.inviteCode !== null) {
      countInviteAttempt(context);
      const normalized = normalizeInviteCode(input.data.inviteCode);
      if (normalized === null) throw new AppError("validation_error", "That invite code is not in the right format.");
      inviteCode = normalized;
    }
    const user = await dependencies.accounts.resolve(
      context.get("authenticatedIdentity"),
      inviteCode,
      input.data.workspaceName,
    );
    return context.json(meResponseSchema.parse({ user }));
  });

  app.use("/organization", authenticate);
  app.use("/organization/*", authenticate);
  app.post("/organization/join-preview", async (context) => {
    if (dependencies.accounts.previewOrganizationJoin === undefined) {
      throw new AppError("internal_error", "Workspace preflight is unavailable.");
    }
    countInviteAttempt(context);
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      throw new AppError("validation_error", "Invalid request body.");
    }
    const input = joinOrganizationRequestSchema.safeParse(body);
    if (!input.success) throw new AppError("validation_error", "Invalid request body.");
    const normalized = normalizeInviteCode(input.data.inviteCode);
    if (normalized === null) throw new AppError("validation_error", "That invite code is not in the right format.");
    const organization = await dependencies.accounts.previewOrganizationJoin(
      getAuthenticatedSubject(context),
      normalized,
    );
    return context.json(organizationResponseSchema.parse({ organization }));
  });
  app.post("/organization/join", async (context) => {
    countInviteAttempt(context);
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      throw new AppError("validation_error", "Invalid request body.");
    }
    const input = joinOrganizationRequestSchema.safeParse(body);
    if (!input.success) throw new AppError("validation_error", "Invalid request body.");
    const normalized = normalizeInviteCode(input.data.inviteCode);
    if (normalized === null) throw new AppError("validation_error", "That invite code is not in the right format.");
    const user = await dependencies.accounts.joinOrganization(
      getAuthenticatedSubject(context),
      normalized,
      input.data.expectedOrganizationId,
    );
    return context.json(meResponseSchema.parse({ user }));
  });
  app.get("/organization", async (context) => {
    const subject = getAuthenticatedSubject(context);
    const organization = await dependencies.accounts.findOrganization(subject.organizationId, subject);
    if (organization === null) throw new AppError("not_found", "Organization not found.");
    return context.json(organizationResponseSchema.parse({ organization }));
  });
  app.patch("/organization", async (context) => {
    if (dependencies.accounts.renameOrganization === undefined) {
      throw new AppError("internal_error", "Renaming a workspace is unavailable.");
    }
    const forbidden = new AppError("forbidden", "Only a workspace administrator can rename the workspace.");
    const subject = getAuthenticatedSubject(context);
    if (subject.role !== "admin") throw forbidden;
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      throw new AppError("validation_error", "The request body is not valid JSON.");
    }
    const input = renameOrganizationRequestSchema.safeParse(body);
    if (!input.success) {
      const [issue] = input.error.issues;
      throw new AppError("validation_error", issue?.code === "unrecognized_keys"
        ? `The server does not accept the field ${issue.keys.join(", ")}.`
        : "A workspace name needs 1 to 80 characters.");
    }
    const organization = await dependencies.accounts.renameOrganization(subject, input.data.name);
    if (organization === null) throw forbidden;
    return context.json(organizationResponseSchema.parse({ organization }));
  });
  app.post("/organization/claim-admin", async (context) => {
    if (dependencies.accounts.claimFirstAdmin === undefined) {
      throw new AppError("internal_error", "First-admin claims are unavailable.");
    }
    const result = await dependencies.accounts.claimFirstAdmin(getAuthenticatedSubject(context));
    if (result.kind === "claimed") {
      return context.json(meResponseSchema.parse({ user: result.user }));
    }
    if (result.kind === "not_member") {
      throw new AppError("forbidden", "Only an active workspace member can claim the first administrator role.");
    }
    throw new AppError("conflict", "A workspace administrator already exists.");
  });

  if (dependencies.projectRepository !== undefined) {
    app.use("/projects", authenticate);
    app.use("/projects/*", authenticate);
    app.route("/projects", createProjectRoutes(
      dependencies.projectRepository,
      dependencies.agentRepository === undefined || dependencies.pathMappingRepository === undefined
        ? undefined
        : { agents: dependencies.agentRepository, pathMappings: dependencies.pathMappingRepository },
    ));
  }
  if (dependencies.viewPreferencesRepository !== undefined) {
    if (dependencies.projectRepository === undefined) {
      throw new Error("A project repository is required for view-preference routes.");
    }
    app.use("/me/preferences", authenticate);
    app.route("/me/preferences", createPreferencesRoutes(dependencies.viewPreferencesRepository, dependencies.projectRepository));
  }
  if (dependencies.pictureRepository !== undefined) {
    app.use("/me/picture", authenticate);
    app.use("/users/*", authenticate);
    app.route("/", createPictureRoutes(dependencies.pictureRepository));
  }
  // Built once: both upload paths hand the same fold the instants they wrote,
  // and it is wrapped so a cache-maintenance failure can never turn a
  // successful upload into a 500 that loses the rows the desktop just sent.
  const onUploaded = dependencies.reportRepository === undefined || dependencies.userDailyRollupRepository === undefined
    ? undefined
    : foldAfterUpload(createRollupService({
      reports: dependencies.reportRepository,
      rollups: dependencies.userDailyRollupRepository,
      ...(dependencies.clock === undefined ? {} : { now: dependencies.clock }),
    }));

  if (dependencies.sessionRepository !== undefined) {
    if (dependencies.projectRepository === undefined) {
      throw new Error("A project repository is required for session routes.");
    }
    const sessionService = createSessionService({
      projects: dependencies.projectRepository,
      sessions: dependencies.sessionRepository,
      clock,
    });
    app.use("/sessions", authenticate);
    app.use("/sessions/*", authenticate);
    app.route("/sessions", createSessionRoutes(sessionService));
  }
  if (dependencies.reportRepository !== undefined) {
    if (dependencies.agentRepository === undefined) {
      throw new Error("An agent repository is required for report routes.");
    }
    const reportService = createReportService({
      reports: dependencies.reportRepository,
      agents: dependencies.agentRepository,
      ...(dependencies.shiftCommitRepository === undefined ? {} : { shiftCommits: dependencies.shiftCommitRepository }),
      ...(dependencies.agentUsageRepository === undefined ? {} : { agentUsage: dependencies.agentUsageRepository }),
      ...(dependencies.userDailyRollupRepository === undefined ? {} : { rollups: dependencies.userDailyRollupRepository }),
      ...(dependencies.clock === undefined ? {} : { now: dependencies.clock }),
    });
    app.use("/reports", authenticate);
    app.use("/reports/*", authenticate);
    app.route("/reports", createReportRoutes(reportService));
    app.use("/me/stats", authenticate);
    app.route("/me/stats", createMeStatsRoutes(reportService));
  }
  if (dependencies.activitySegmentRepository !== undefined) {
    const activityService = createActivityService({
      segments: dependencies.activitySegmentRepository,
      ...(dependencies.deviceRepository === undefined ? {} : { devices: dependencies.deviceRepository }),
      ...(onUploaded === undefined ? {} : { onUploaded }),
      clock,
    });
    app.use("/activity", authenticate);
    app.use("/activity/*", authenticate);
    app.route("/activity", createActivityRoutes(activityService));
  }
  if (dependencies.deviceRepository !== undefined) {
    app.use("/devices", authenticate);
    app.route("/devices", createDeviceRoutes(dependencies.deviceRepository));
  }
  if (dependencies.agentSessionRepository !== undefined) {
    if (dependencies.pathMappingRepository === undefined || dependencies.sessionRepository === undefined) {
      throw new Error("Path mapping and session repositories are required for agent-session routes.");
    }
    const agentSessionService = createAgentSessionService({
      agentSessions: dependencies.agentSessionRepository,
      pathMappings: dependencies.pathMappingRepository,
      sessions: dependencies.sessionRepository,
      ...(dependencies.agentRepository === undefined ? {} : { agents: dependencies.agentRepository }),
      ...(onUploaded === undefined ? {} : { onUploaded }),
      clock,
    });
    app.use("/agent-sessions", authenticate);
    app.use("/agent-sessions/*", authenticate);
    app.route("/agent-sessions", createAgentSessionRoutes(agentSessionService));
  }
  if (dependencies.agentRepository !== undefined) {
    if (dependencies.reportRepository === undefined) {
      throw new Error("A report repository is required for agent routes.");
    }
    const agentService = createAgentService({
      agents: dependencies.agentRepository,
      reports: dependencies.reportRepository,
      ...(dependencies.shiftCommitRepository === undefined ? {} : { shiftCommits: dependencies.shiftCommitRepository }),
      ...(dependencies.agentUsageRepository === undefined ? {} : { agentUsage: dependencies.agentUsageRepository }),
      clock,
    });
    app.use("/agents", authenticate);
    app.use("/agents/*", authenticate);
    app.route("/agents", createAgentRoutes(agentService));
  }
  if (dependencies.shiftCommitRepository !== undefined) {
    if (dependencies.agentSessionRepository === undefined) {
      throw new Error("An agent session repository is required for shift-commit routes.");
    }
    const shiftCommitService = createShiftCommitService({
      shiftCommits: dependencies.shiftCommitRepository,
      agentSessions: dependencies.agentSessionRepository,
      ...(dependencies.agentRepository === undefined ? {} : { agents: dependencies.agentRepository }),
      clock,
    });
    app.use("/shift-commits", authenticate);
    app.use("/shift-commits/*", authenticate);
    app.route("/shift-commits", createShiftCommitRoutes(shiftCommitService));
  }
  if (dependencies.agentUsageRepository !== undefined) {
    if (dependencies.agentSessionRepository === undefined) {
      throw new Error("An agent session repository is required for agent-usage routes.");
    }
    const agentUsageService = createAgentUsageService({
      agentUsage: dependencies.agentUsageRepository,
      agentSessions: dependencies.agentSessionRepository,
      ...(dependencies.agentRepository === undefined ? {} : { agents: dependencies.agentRepository }),
      clock,
    });
    app.use("/agent-usage", authenticate);
    app.use("/agent-usage/*", authenticate);
    app.route("/agent-usage", createAgentUsageRoutes(agentUsageService));
  }
  if (dependencies.pathMappingRepository !== undefined) {
    if (dependencies.projectRepository === undefined) {
      throw new Error("A project repository is required for path-mapping routes.");
    }
    const pathMappingService = createPathMappingService({
      pathMappings: dependencies.pathMappingRepository,
      projects: dependencies.projectRepository,
      clock,
    });
    app.use("/path-mappings", authenticate);
    app.use("/path-mappings/*", authenticate);
    app.route("/path-mappings", createPathMappingRoutes(pathMappingService));
  }

  return app;
}
