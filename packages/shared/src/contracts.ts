import { z } from "zod";

import { inviteCodePattern } from "./invite-code.js";
import { PROJECT_COLORS, PROJECT_ICONS } from "./project-appearance.js";

const idSchema = z.string().uuid();
const timestampSchema = z.string().datetime({ offset: true });
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const year = Number.parseInt(value.slice(0, 4), 10);
  const month = Number.parseInt(value.slice(5, 7), 10);
  const day = Number.parseInt(value.slice(8, 10), 10);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
});

export const sessionStatusValues = ["running", "stopped", "needs_review"] as const;
export const sessionStatusSchema = z.enum(sessionStatusValues);

/**
 * How a session learned which project it belongs to, which is exactly what
 * makes its seconds attributed or not.
 *
 * - `manual`: a legacy row from the retired start/stop timer. A human named the
 *   project when they pressed start.
 * - `selected`: the person picked a project to track into, and this session ran
 *   while that choice stood.
 * - `agent`: an agent session's working directory resolved to the project.
 * - `default`: nothing named a project, so the session fell back to the user's
 *   default project. These are the unattributed seconds.
 */
export const sessionAttributionValues = ["manual", "selected", "agent", "default"] as const;
export const sessionAttributionSchema = z.enum(sessionAttributionValues);

/** Every source except `default` names the project on purpose. */
export const isAttributed = (attribution: SessionAttribution): boolean => attribution !== "default";

export const userSchema = z
  .object({
    id: idSchema,
    email: z.string().email(),
    name: z.string().min(1),
    organizationId: idSchema,
    role: z.enum(["admin", "member"]).default("member"),
    /** Names the stored picture in its URL; null without one, absent from a server that predates pictures. */
    pictureVersion: z.string().min(1).nullable().optional(),
  })
  .strict();

export const meResponseSchema = z.object({ user: userSchema }).strict();

export const organizationSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1),
    inviteCode: z.string().regex(inviteCodePattern),
  })
  .strict();

export const organizationResponseSchema = z.object({ organization: organizationSchema }).strict();

/** A workspace's name, as sign-up names it and a rename changes it. */
const workspaceNameSchema = z.string().trim().min(1).max(80);

/** Sent once, right after sign-up, to place the new account in an existing organization. */
export const provisionAccountRequestSchema = z
  .object({
    /** Null means no code: desktop builds up to 0.2.2 send it that way. */
    inviteCode: z.string().min(1).nullish(),
    /** Names the workspace this account starts; ignored when an invite code joins one instead. */
    workspaceName: workspaceNameSchema.optional(),
  })
  .strict();

/** Sent by an existing account that wants to move into a teammate's workspace. */
export const joinOrganizationRequestSchema = z
  .object({ inviteCode: z.string().min(1), expectedOrganizationId: idSchema.optional() })
  .strict();

/** Sent by a workspace administrator to change the name of the caller's own workspace. */
export const renameOrganizationRequestSchema = z.object({ name: workspaceNameSchema }).strict();

function validateCalendarAndInstantBounds(
  value: { from?: string | undefined; to?: string | undefined; fromAt?: string | undefined; toExclusiveAt?: string | undefined },
  context: z.RefinementCtx,
): void {
  const hasCalendarBoundary = value.from !== undefined || value.to !== undefined;
  const hasInstantBoundary = value.fromAt !== undefined || value.toExclusiveAt !== undefined;
  if (hasCalendarBoundary && hasInstantBoundary) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Calendar and instant bounds cannot be combined." });
  }
  if ((value.fromAt === undefined) !== (value.toExclusiveAt === undefined)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Instant bounds must be supplied together." });
  }
}

/**
 * Which agent runtime produced a session. Deliberately *not* an enum: the
 * roster in `agent-runtimes.json` decides what SIQshift can say about a
 * runtime, never whether it may be recorded. A runtime nobody has declared yet
 * is stored under its own id rather than collapsed into `other` or rejected,
 * so support for a new CLI is a roster entry, not a schema migration.
 *
 * The shape is the contract: lowercase snake_case, which is what every
 * declared id already is.
 */
export const agentSourcePattern = /^[a-z][a-z0-9_]*$/;
export const agentSourceSchema = z.string().max(40).regex(agentSourcePattern);

/**
 * The dashboard's project scope: everything, one project, or the unassigned
 * bucket — sessions whose project nothing named (`attribution = 'default'`).
 */
export const projectScopeSchema = z.union([z.literal("all"), z.literal("unassigned"), idSchema]);

export const leaderboardFiltersSchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    fromAt: timestampSchema.optional(),
    toExclusiveAt: timestampSchema.optional(),
    /** Absent means all projects. */
    scope: projectScopeSchema.optional(),
  })
  .strict()
  .superRefine(validateCalendarAndInstantBounds);

/**
 * Active time split by how many agents ran at once, plus the agent runtime
 * that fell outside the person's presence entirely. The buckets sum to
 * `activeSeconds`; `t1 + 2·t2 + 3·t3plus + away` reconstructs `agentSeconds`
 * up to slice truncation at t3plus.
 */
export const concurrencySchema = z
  .object({
    t0Seconds: z.number().int().nonnegative().safe(),
    t1Seconds: z.number().int().nonnegative().safe(),
    t2Seconds: z.number().int().nonnegative().safe(),
    t3PlusSeconds: z.number().int().nonnegative().safe(),
    awaySeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

/**
 * One agent runtime's share of a person's agent time; sums to agentSeconds,
 * never to activeSeconds. A row folds together every session of one
 * (runtime, model) pair, so it also carries the session-level facts the
 * monitoring table needs: how many sessions that was, the peak number that
 * ran at once, and the median session length.
 */
export const agentSplitSchema = z
  .object({
    source: agentSourceSchema,
    model: z.string().min(1).max(200).nullable(),
    durationSeconds: z.number().int().nonnegative().safe(),
    /** How many agent sessions this row folds together, clipped to the range. */
    sessionCount: z.number().int().nonnegative().safe(),
    /** Peak number of these sessions running at the same moment in the range. */
    maxConcurrent: z.number().int().nonnegative().safe(),
    /** Median length of those sessions, in seconds; 0 with no sessions. */
    medianSeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

/**
 * The four token counters a runtime's own session logs report, summed over a
 * scope. Kept as one strict object so every surface carries the same split.
 */
export const tokenTotalsSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().safe(),
    outputTokens: z.number().int().nonnegative().safe(),
    cacheCreationInputTokens: z.number().int().nonnegative().safe(),
    cacheReadInputTokens: z.number().int().nonnegative().safe(),
  })
  .strict();

/**
 * One hour of the caller's local calendar for the line graphs: active time
 * and agent runtime bucketed to the hour, so the chart's x-axis reads
 * midnight-to-midnight on the viewer's clock rather than UTC's.
 *
 * The token fields are null, never zero, when nothing in the hour reported
 * tokens: the chart breaks its line instead of drawing a zero that never
 * happened.
 */
export const hourlyBucketSchema = z
  .object({
    /** Inclusive start of the hour, an instant on the caller's local calendar. */
    hourStart: timestampSchema,
    activeSeconds: z.number().int().nonnegative().safe(),
    agentSeconds: z.number().int().nonnegative().safe(),
    inputTokens: z.number().int().nonnegative().safe().nullable(),
    outputTokens: z.number().int().nonnegative().safe().nullable(),
    cacheCreationInputTokens: z.number().int().nonnegative().safe().nullable(),
    cacheReadInputTokens: z.number().int().nonnegative().safe().nullable(),
  })
  .strict();

/**
 * One row of the board: who, how long, and the two measured numbers the row
 * actually renders.
 *
 * Deliberately not the concurrency split or the per-agent breakdown. Both used
 * to ride here and no client ever read either - the web board reads the rank,
 * the name and the two durations, and the desktop's decoder does not even
 * declare the other two. Computing them meant measuring every member's
 * concurrency sweep and per-model split on every board request, which is the
 * work a stored daily fold exists to avoid. A person's concurrency rows come
 * from `/me/stats`, where they are rendered.
 */
export const leaderboardEntrySchema = z
  .object({
    rank: z.number().int().positive(),
    user: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    durationSeconds: z.number().int().nonnegative().safe(),
    sessionCount: z.number().int().nonnegative().safe(),
    attributedSeconds: z.number().int().nonnegative().safe(),
    unattributedSeconds: z.number().int().nonnegative().safe(),
    /** Union of working intervals — the human-hours number the board ranks by. */
    activeSeconds: z.number().int().nonnegative().safe(),
    /** Summed agent runtime. May exceed activeSeconds; that is leverage, not a bug. */
    agentSeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

export const leaderboardResponseSchema = z
  .object({
    filters: leaderboardFiltersSchema,
    totalDurationSeconds: z.number().int().nonnegative().safe(),
    /** Median completed-session length in this scope and range; null with no sessions. */
    medianSessionSeconds: z.number().int().nonnegative().safe().nullable(),
    entries: z.array(leaderboardEntrySchema),
  })
  .strict();

/** The workspace view takes the leaderboard's range and project scope, and nothing else. */
export const workspaceReportFiltersSchema = leaderboardFiltersSchema;

/** One bucket of the team's line graph: every member's active time and agent runtime in it, added up. */
export const workspaceHourlyBucketSchema = z
  .object({
    hourStart: timestampSchema,
    activeSeconds: z.number().int().nonnegative().safe(),
    agentSeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

/** A board row as the workspace view draws it: rank, person, their two numbers and the project they spent most time on. */
export const workspaceMemberSchema = z
  .object({
    rank: z.number().int().positive(),
    user: z.object({
      id: idSchema,
      name: z.string().min(1),
      /** Names the member's picture in its URL; null without one, absent from a server that predates pictures. */
      pictureVersion: z.string().min(1).nullable().optional(),
    }).strict(),
    activeSeconds: z.number().int().nonnegative().safe(),
    agentSeconds: z.number().int().nonnegative().safe(),
    /** The project with the most recorded time in range; null for a member who recorded none. */
    project: z.object({ id: idSchema, name: z.string().min(1) }).strict().nullable(),
  })
  .strict();

/**
 * The caller's workspace in one read, laid out as the home page's example
 * workspace: two totals, the two-line graph, the board and the breakdowns.
 * Every sum is made on the server, so a dashboard draws the numbers as given.
 */
export const workspaceReportResponseSchema = z
  .object({
    filters: workspaceReportFiltersSchema,
    /** The members' active time added up: two people working the same hour make two hours. */
    activeSeconds: z.number().int().nonnegative().safe(),
    /** The members' agent runtime added up. */
    agentSeconds: z.number().int().nonnegative().safe(),
    /** One bucket per local hour of a bounded range; empty for all time or with nothing to plot. */
    hourly: z.array(workspaceHourlyBucketSchema),
    /** Recorded time per project across the team, heaviest first. */
    projects: z.array(z.object({
      project: z.object({
        id: idSchema,
        name: z.string().min(1),
        /** The icon and color the project list shows for it; absent from a server that predates them. */
        icon: z.enum(PROJECT_ICONS).nullable().optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
      }).strict(),
      durationSeconds: z.number().int().nonnegative().safe(),
    }).strict()),
    /** Agent runtime per agent runtime, heaviest first. */
    agents: z.array(z.object({
      source: agentSourceSchema,
      durationSeconds: z.number().int().nonnegative().safe(),
    }).strict()),
    /** Every member, zeros included, ranked as the leaderboard ranks them. */
    members: z.array(workspaceMemberSchema),
  })
  .strict();

/**
 * The saved dashboard view state, stored server-side. The web dashboard reads
 * and writes its range only; the scope is still accepted, but no screen offers
 * one since issue 220. Last write wins.
 */
export const viewPreferencesSchema = z
  .object({
    scope: projectScopeSchema,
    range: z.enum(["today", "7d", "30d", "90d", "all"]),
  })
  .strict();

export const viewPreferencesUpdateSchema = viewPreferencesSchema.partial()
  .refine((value) => value.scope !== undefined || value.range !== undefined);

export const projectListItemSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1),
    /** The icon a member picked, else the one assigned from the id; absent from a server that predates it. */
    icon: z.enum(PROJECT_ICONS).nullable().optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    createdAt: z.string().datetime(),
    isArchived: z.boolean(),
    isDefault: z.boolean().default(false),
  })
  .strict();

export const projectListResponseSchema = z.object({
  projects: z.array(projectListItemSchema),
  selectedProjectId: idSchema.nullable().default(null),
}).strict();

/**
 * The "New project…" box in both apps; the response reuses the list-item
 * shape. `repoKey` names one of `/projects/repositories`' entries, and the
 * project is then created with a folder link for that repository.
 */
export const projectCreateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    repoKey: z.string().min(1).max(1005).optional(),
  })
  .strict();

/**
 * A repository the caller's own agents worked in that none of the caller's
 * folder links claims yet. Only the caller's own agents are read, whatever
 * their role, so `repoRoot` is always a path its reader already owns.
 */
export const repositoryChoiceSchema = z
  .object({
    repoKey: z.string().min(1).max(1005),
    name: z.string().min(1).max(200),
    /** The normalized remote (`github.com/owner/repo`); null for a repository with none. */
    remote: z.string().min(1).nullable(),
    repoRoot: z.string().min(1).max(500),
  })
  .strict();

export const repositoryChoiceListResponseSchema = z
  .object({ repositories: z.array(repositoryChoiceSchema) })
  .strict();

export const projectUpdateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    isArchived: z.boolean().optional(),
    /** Any member may pick the icon and color, from the built-in lists only. */
    icon: z.enum(PROJECT_ICONS).optional(),
    color: z.enum(PROJECT_COLORS).optional(),
  })
  .strict()
  .refine((value) =>
    value.name !== undefined
    || value.isArchived !== undefined
    || value.icon !== undefined
    || value.color !== undefined);

/** What deleting a project would take with it; shown in the confirm dialog. */
export const projectUsageResponseSchema = z
  .object({
    sessionCount: z.number().int().nonnegative().safe(),
    durationSeconds: z.number().int().nonnegative().safe(),
    agentSessionCount: z.number().int().nonnegative().safe(),
    /** Roster identities filed under the project; they move with it or retire. */
    agentCount: z.number().int().nonnegative().safe(),
  })
  .strict();

/**
 * Destroys a project. `reassignTo` moves its sessions to another project
 * first; null deletes them with the project. The default project and the
 * caller's last project refuse to die.
 */
export const projectDeleteRequestSchema = z
  .object({
    reassignTo: idSchema.nullable(),
  })
  .strict();

const sessionBaseSchema = z
  .object({
    id: idSchema,
    clientId: idSchema,
    projectId: idSchema,
    description: z.string().max(1_000).nullable(),
    startedAt: timestampSchema,
    idleSeconds: z.number().int().nonnegative(),
    attribution: sessionAttributionSchema,
  })
  .strict();

const runningSessionSchema = sessionBaseSchema.extend({
  status: z.literal("running"),
  stoppedAt: z.null(),
  durationSeconds: z.null(),
});

const stoppedSessionSchema = sessionBaseSchema.extend({
  status: z.literal("stopped"),
  stoppedAt: timestampSchema,
  durationSeconds: z.number().int().nonnegative(),
});

const needsReviewSessionSchema = sessionBaseSchema.extend({
  status: z.literal("needs_review"),
  stoppedAt: timestampSchema,
  durationSeconds: z.number().int().nonnegative(),
});

export const sessionSchema = z.discriminatedUnion("status", [
  runningSessionSchema,
  stoppedSessionSchema,
  needsReviewSessionSchema,
]);

export const sessionStartRequestSchema = z
  .object({
    clientId: idSchema,
    projectId: idSchema.optional(),
    deviceId: idSchema,
    description: z.string().max(1_000).optional(),
    startedAt: timestampSchema.optional(),
  })
  .strict();

export const sessionStartResponseSchema = z.object({ session: sessionSchema }).strict();

export const sessionStopRequestSchema = z
  .object({
    stoppedAt: timestampSchema,
    idleSeconds: z.number().int().nonnegative().default(0),
  })
  .strict();

export const sessionStopResponseSchema = z.object({ session: z.union([stoppedSessionSchema, needsReviewSessionSchema]) }).strict();
export const currentSessionResponseSchema = z.object({ session: runningSessionSchema.nullable() }).strict();

/**
 * One finished session observed by the desktop monitor. The desktop decides the
 * boundaries and the project; the server validates and stores. `clientId` makes
 * a replayed batch idempotent, exactly as it does for activity segments.
 */
export const observedSessionUploadSchema = z
  .object({
    clientId: idSchema,
    projectId: idSchema,
    attribution: sessionAttributionSchema.exclude(["manual"]),
    startedAt: timestampSchema,
    stoppedAt: timestampSchema,
    idleSeconds: z.number().int().nonnegative().default(0),
  })
  .strict();

export const observedSessionBatchRequestSchema = z
  .object({
    sessions: z.array(observedSessionUploadSchema).min(1).max(500),
  })
  .strict();

export const observedSessionBatchResponseSchema = z
  .object({
    accepted: z.number().int().nonnegative(),
    rejected: z.array(z.object({ clientId: idSchema, reason: z.string().min(1) }).strict()),
  })
  .strict();

export const reportFiltersSchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    fromAt: timestampSchema.optional(),
    toExclusiveAt: timestampSchema.optional(),
    projectId: idSchema.optional(),
    userId: idSchema.optional(),
    /** The dashboard scope; `projectId` remains for callers that already name one. */
    scope: projectScopeSchema.optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict()
  .superRefine(validateCalendarAndInstantBounds);

const completedReportStatusSchema = z.enum(["stopped", "needs_review"]);

export const reportRowSchema = z
  .object({
    id: idSchema,
    user: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    project: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    description: z.string().max(1_000).nullable(),
    status: completedReportStatusSchema,
    startedAt: timestampSchema,
    stoppedAt: timestampSchema,
    idleSeconds: z.number().int().nonnegative().safe(),
    durationSeconds: z.number().int().nonnegative().safe(),
    attribution: sessionAttributionSchema,
    attributedSeconds: z.number().int().nonnegative().safe(),
    unattributedSeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

export const reportResponseSchema = z
  .object({
    filters: reportFiltersSchema,
    totalDurationSeconds: z.number().int().nonnegative().safe(),
    pagination: z.object({
      page: z.number().int().positive(),
      pageSize: z.number().int().positive().max(200),
      totalRows: z.number().int().nonnegative().safe(),
      totalPages: z.number().int().nonnegative().safe(),
    }).strict(),
    rows: z.array(reportRowSchema),
  })
  .strict();

export const activitySegmentKindValues = ["active", "idle", "locked", "suspended"] as const;
export const activitySegmentKindSchema = z.enum(activitySegmentKindValues);

/** One coarse OS-activity span uploaded by the desktop monitor; `clientId` makes replays idempotent. */
export const activitySegmentUploadSchema = z
  .object({
    clientId: idSchema,
    deviceId: idSchema,
    kind: activitySegmentKindSchema,
    processName: z.string().max(200).optional(),
    startedAt: timestampSchema,
    endedAt: timestampSchema,
  })
  .strict();

export const activitySegmentBatchRequestSchema = z
  .object({
    segments: z.array(activitySegmentUploadSchema).min(1).max(500),
  })
  .strict();

export const activitySegmentBatchResponseSchema = z
  .object({
    accepted: z.number().int().nonnegative(),
    rejected: z.array(z.object({ clientId: idSchema, reason: z.string().min(1) }).strict()),
  })
  .strict();

/**
 * The header every desktop request carries, naming the build that sent it. A
 * header rather than a body field because the body schemas are strict: a newer
 * desktop against an older API would otherwise have every upload refused.
 * Builds that predate it send none.
 */
export const APP_VERSION_HEADER = "x-siqshift-app-version";
export const appVersionSchema = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);

/** One of a member's machines, as its segment uploads last described it. */
export const deviceSchema = z
  .object({
    id: idSchema,
    /** The build the machine last uploaded from; null for one too old to say. */
    appVersion: appVersionSchema.nullable(),
    lastSeenAt: timestampSchema,
  })
  .strict();

export const deviceListFiltersSchema = z
  .object({
    /** A teammate, which only an administrator may read; absent means the caller. */
    userId: idSchema.optional(),
  })
  .strict();

/** The member's machines, the most recently seen first. */
export const deviceListResponseSchema = z.object({ devices: z.array(deviceSchema) }).strict();

export const agentEventKindValues = ["started", "ended", "heartbeat"] as const;
export const agentEventKindSchema = z.enum(agentEventKindValues);

/**
 * What an open agent session is doing: `working` on a prompt, or `waiting` for
 * its person, done with its turn or held on a permission prompt. The hook
 * learns it from the runtime's own prompt and stop events.
 */
export const agentSessionStateValues = ["working", "waiting"] as const;
export const agentSessionStateSchema = z.enum(agentSessionStateValues);

/**
 * One lifecycle event drained from an agent-hook or browser spool; keyed server-side by
 * (source, externalSessionId). Browser spans carry the matched `ruleId` instead of a `cwd`:
 * exactly one of the two must be present, `ruleId` iff the source is `browser`.
 *
 * `model` is what the runtime was driving, recorded beside the runtime and
 * never derived from it: `pi` running `deepseek-v4-pro` is still `pi`, and the
 * model alone never names a runtime. It is optional because plenty of hook
 * payloads do not carry one, and a guessed model is worse than none.
 */
export const agentSessionEventSchema = z
  .object({
    source: agentSourceSchema,
    externalSessionId: z.string().min(1).max(200),
    event: agentEventKindSchema,
    occurredAt: timestampSchema,
    cwd: z.string().min(1).max(1_000).optional(),
    /**
     * The git repository the working directory sits in, when the hook could
     * probe one. Optional, so a desktop from before the probe shipped simply
     * never sends it and its shifts graduate late from their commits instead.
     */
    repoRoot: z.string().min(1).max(1_000).optional(),
    /**
     * The repository's `origin` remote, as the hook read it - any spelling git
     * accepts. The server normalizes it (`github.com/owner/repo`) and keys the
     * agent identity on that, which is what makes every worktree of one
     * repository, and a second checkout of it under another directory name,
     * one agent instead of one per path. Optional: a desktop from before the
     * probe shipped never sends it, and a repository with no remote has none,
     * and both fall back to the repo root exactly as identity worked before.
     */
    repoRemote: z.string().min(1).max(1_000).optional(),
    model: z.string().min(1).max(200).optional(),
    ruleId: idSchema.optional(),
    /** The session's state from this event on. Optional: a desktop from before it shipped never sends one. */
    state: agentSessionStateSchema.optional(),
  })
  .strict()
  .superRefine((event, ctx) => {
    // Browser spans carry a `ruleId` and no `cwd`; agent events carry a `cwd`
    // and no `ruleId`. Exactly one of the two, and the presence of `ruleId` is
    // reserved for the `browser` source so a hook payload cannot smuggle a
    // rule past the cwd resolver.
    if (event.source === "browser") {
      // A browser span has no working directory, so it has no repository
      // either; accepting one would hand a repo to a path that never resolves
      // it. The clause rides here rather than in the object because the field
      // is legal on every other source.
      if (
        event.ruleId === undefined
        || event.cwd !== undefined
        || event.repoRoot !== undefined
        || event.repoRemote !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Browser spans carry a ruleId and no cwd, repoRoot or repoRemote.",
        });
      }
    } else {
      if (event.cwd === undefined || event.ruleId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Agent events carry a cwd and no ruleId.",
        });
      }
    }
  });

export const agentSessionEventBatchRequestSchema = z
  .object({
    events: z.array(agentSessionEventSchema).min(1).max(500),
  })
  .strict();

export const agentSessionEventBatchResponseSchema = z
  .object({
    results: z.array(z
      .object({
        externalSessionId: z.string().min(1).max(200),
        accepted: z.boolean(),
        reason: z.string().min(1).optional(),
      })
      .strict()),
  })
  .strict();

/**
 * A roster agent's standing. Everything starts `anonymous` when first seen;
 * a member naming one registers it in the same write, and `retired` is where
 * merged losers and decommissioned workers go - rows are never deleted.
 */
export const agentStatusValues = ["anonymous", "registered", "retired"] as const;
export const agentStatusSchema = z.enum(agentStatusValues);

/**
 * A codebase label - a name like `siqshift`: the repository's own name when an
 * agent's identity is keyed on its remote, and the last segment of a repo root
 * or working directory otherwise - so the surfaces can say which codebase an
 * agent worked without handing anyone a path. Paths themselves stay behind
 * the `repoRoot` rule.
 */
export const repoLabelSchema = z.string().min(1).max(200);

export const agentSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1).max(200),
    source: agentSourceSchema,
    status: agentStatusSchema,
    owner: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    project: z.object({ id: idSchema, name: z.string().min(1) }).strict().nullable(),
    /**
     * The codebase this agent works, as a name (`agentCodebaseLabel`): the
     * repository's own name from a remote key, a folder name from a path key.
     * Safe for every member, exactly as a shift's `repo` label is. Absent on
     * the operator's unassigned bucket, and on an API from before v2.
     */
    repoName: repoLabelSchema.optional(),
    /**
     * The full working directory behind that name, projected only to the
     * agent's owner and workspace admins - the same rule
     * `shiftCommitViewSchema.repoRoot` follows.
     *
     * Both fields are optional rather than nullable on purpose: `PATCH
     * /agents/:id` re-validates the whole merged record against this schema,
     * so a required-but-nullable field missing from that literal would fail
     * every rename on a field the request never mentions, and optionality is
     * what lets a non-owner's projection omit the path instead of blanking it.
     */
    repoRoot: z.string().min(1).max(1_000).optional(),
    createdAt: timestampSchema,
  })
  .strict();

export const agentsListResponseSchema = z.object({ agents: z.array(agentSchema) }).strict();

/** Rename, register/retire, or hand the agent to another member. */
export const agentPatchRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    status: z.enum(["registered", "retired"]).optional(),
    ownerUserId: idSchema.optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.status !== undefined || value.ownerUserId !== undefined);

/** POST /agents/:id/merge - the path's :id is the winner. */
export const agentMergeRequestSchema = z.object({ loserId: idSchema }).strict();

export const agentPaystubFiltersSchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    fromAt: timestampSchema.optional(),
    toExclusiveAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine(validateCalendarAndInstantBounds);

/**
 * Whether a shift commit held: `pending` until the desktop's local read-only
 * verification decides, then terminally `merged`, `reverted`, or `orphaned`.
 */
export const shiftCommitVerificationValues = ["pending", "merged", "reverted", "orphaned"] as const;
export const shiftCommitVerificationSchema = z.enum(shiftCommitVerificationValues);

export const shiftCommitViewSchema = z
  .object({
    id: idSchema,
    /**
     * A working directory, so it reaches only the agent's owner and workspace
     * admins; absent for everyone else rather than blanked.
     */
    repoRoot: z.string().min(1).max(1_000).optional(),
    branch: z.string().min(1).max(500).nullable(),
    sha: z.string().regex(/^[0-9a-f]{40,64}$/),
    subject: z.string().max(500),
    authoredAt: timestampSchema,
    verification: shiftCommitVerificationSchema,
    verifiedAt: timestampSchema.nullable(),
  })
  .strict();

const heldRateSchema = z.number().min(0).max(1).nullable();

/**
 * One agent's pay period: hours, shifts, and the commits it recorded with how
 * they held up. Commit counts are all zero and heldRate null until shift
 * commits exist - the schema ships complete so the web parses one shape. The
 * token totals follow the same rule: zeros under `tokensReported: false` until
 * a usage bucket lands.
 */
export const agentPaystubResponseSchema = z
  .object({
    agent: agentSchema,
    filters: agentPaystubFiltersSchema,
    totals: z
      .object({
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
        commitsRecorded: z.number().int().nonnegative().safe(),
        commitsPending: z.number().int().nonnegative().safe(),
        commitsMerged: z.number().int().nonnegative().safe(),
        commitsReverted: z.number().int().nonnegative().safe(),
        commitsOrphaned: z.number().int().nonnegative().safe(),
        /** merged / decided; null while nothing has been decided. */
        heldRate: heldRateSchema,
        /** Token totals over the range; reads as zeros while tokensReported is false. */
        tokens: tokenTotalsSchema,
        /** Whether any usage rows exist for this agent in range - rows, not nonzero sums. */
        tokensReported: z.boolean(),
        /**
         * The union of the owner's working intervals in range - their active
         * time, the denominator leverage divides this agent's runtime by.
         * Optional the way every field added after a response shipped is: the
         * API and the dashboard deploy separately, so a client built after
         * this must read its absence as absence rather than as a zero.
         */
        ownerActiveSeconds: z.number().int().nonnegative().safe().optional(),
        /**
         * This agent's runtime that fell outside its owner's presence
         * entirely; `agentSeconds - awaySeconds` is the runtime they were
         * there for. Same split the member breakdown reads, scoped to one
         * agent instead of all of a person's.
         */
        awaySeconds: z.number().int().nonnegative().safe().optional(),
      })
      .strict(),
    /**
     * The model mix in range: one entry per distinct model the shifts named,
     * unnamed shifts under null. `tokens` is the model's own split of the
     * usage counters; null when this model reported nothing, so absence stays
     * absence. The session facts mirror `agentSplitSchema`, so the Agent
     * sessions table reads the same six columns for an agent as for a person.
     */
    models: z.array(z
      .object({
        model: z.string().min(1).max(200).nullable(),
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
        /** Peak number of this model's shifts running at the same moment in range. */
        maxConcurrent: z.number().int().nonnegative().safe().optional(),
        /** Median length of those shifts, in seconds; 0 with no shifts. */
        medianSeconds: z.number().int().nonnegative().safe().optional(),
        tokens: tokenTotalsSchema.nullable(),
      })
      .strict()),
    /**
     * Which codebases the agent worked in range, heaviest first: the shifts'
     * own repo labels grouped and summed. Shifts whose working directory
     * nothing recorded group under null.
     */
    codebases: z.array(z
      .object({
        repo: repoLabelSchema.nullable(),
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
      })
      .strict()),
    shifts: z.array(z
      .object({
        id: idSchema,
        startedAt: timestampSchema,
        endedAt: timestampSchema.nullable(),
        model: z.string().min(1).max(200).nullable(),
        durationSeconds: z.number().int().nonnegative().safe(),
        /**
         * The codebase this shift worked in - the last segment of its repo
         * root, or of its working directory when it recorded no commit. A
         * name, not a path, so it reaches every member of the workspace; the
         * path itself stays under the `repoRoot` rule. Null when the shift
         * recorded neither.
         */
        repo: repoLabelSchema.nullable(),
        commits: z.array(shiftCommitViewSchema),
      })
      .strict()),
    /** Six weekly buckets, oldest first, computed server-side. */
    trend: z.array(z
      .object({
        periodStartAt: timestampSchema,
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
        heldRate: heldRateSchema,
      })
      .strict()),
    /**
     * The agent's own hourly series over the filter range, tiled exactly like
     * the member-stats one: `agentSeconds` is this agent's summed runtime,
     * `activeSeconds` its owner's active time in the same hour (the human
     * line the runtime is read against), and the token fields stay null in
     * hours nothing reported. Empty for the unbounded range.
     */
    hourly: z.array(hourlyBucketSchema),
  })
  .strict();

export const agentsReportSortValues = ["hours", "tokens"] as const;
export const agentsReportSortSchema = z.enum(agentsReportSortValues);

export const agentsReportFiltersSchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    fromAt: timestampSchema.optional(),
    toExclusiveAt: timestampSchema.optional(),
    /** Absent means all projects. */
    scope: projectScopeSchema.optional(),
    /** Absent keeps roster order; a value ranks rows by that measure, heaviest first. */
    sort: agentsReportSortSchema.optional(),
  })
  .strict()
  .superRefine(validateCalendarAndInstantBounds);

/**
 * One agent's row in the org-wide pay-run report: hours, shifts, and how its
 * commits held up. Agents with zero activity in range still appear, since the
 * roster - not the interval data - decides which rows exist.
 */
export const agentsReportRowSchema = z
  .object({
    agent: agentSchema,
    agentSeconds: z.number().int().nonnegative().safe(),
    shiftCount: z.number().int().nonnegative().safe(),
    commitsRecorded: z.number().int().nonnegative().safe(),
    commitsPending: z.number().int().nonnegative().safe(),
    commitsMerged: z.number().int().nonnegative().safe(),
    commitsReverted: z.number().int().nonnegative().safe(),
    commitsOrphaned: z.number().int().nonnegative().safe(),
    /** merged / decided; null while nothing has been decided. */
    heldRate: heldRateSchema,
    /** Distinct models this agent's shifts named in range, capped; empty when none named one. */
    models: z.array(z.string().min(1).max(200)).max(20),
    /** Distinct codebases this agent's shifts worked in range, capped; empty when none recorded one. */
    repos: z.array(repoLabelSchema).max(20),
    /** Token totals over the range; reads as zeros while tokensReported is false. */
    tokens: tokenTotalsSchema,
    /** Whether any usage rows exist for this agent in range - rows, not nonzero sums. */
    tokensReported: z.boolean(),
  })
  .strict();

export const agentsReportResponseSchema = z
  .object({
    filters: agentsReportFiltersSchema,
    headcount: z
      .object({
        total: z.number().int().nonnegative().safe(),
        /** Everyone still on the clock: anonymous and registered alike. */
        active: z.number().int().nonnegative().safe(),
        retired: z.number().int().nonnegative().safe(),
      })
      .strict(),
    rows: z.array(agentsReportRowSchema),
  })
  .strict();

/**
 * One bar of the token chart. Every figure is summed on the server, so a
 * client draws `tokens` as it is and adds nothing: `tokensIn` is fresh input
 * plus both cache sides, the same "in" the agent rows report, and `tokens` is
 * in plus out. Null, never zero, when nothing in the bucket reported tokens.
 */
export const tokenBucketSchema = z
  .object({
    /** Inclusive start of the bucket, an instant on the caller's local calendar. */
    start: timestampSchema,
    tokensIn: z.number().int().nonnegative().safe().nullable(),
    tokensOut: z.number().int().nonnegative().safe().nullable(),
    tokens: z.number().int().nonnegative().safe().nullable(),
  })
  .strict();

/**
 * Tokens burned over a range, bucketed by the hour across a one-day range and
 * by the day across anything longer. An unbounded range has no buckets, the
 * same refusal the hourly series makes.
 */
export const tokenChartSchema = z
  .object({
    bucketSeconds: z.number().int().positive().safe(),
    /** Every project's tokens together. */
    buckets: z.array(tokenBucketSchema),
    /**
     * Each project the range's shifts or tokens ran under, most tokens first.
     * A shift that named no project counts under the workspace's default
     * project, the same rule the project rows follow. `tokens` is the
     * project's total over the range, and zero means its shifts reported
     * none.
     */
    projects: z.array(z
      .object({
        project: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
        tokens: z.number().int().nonnegative().safe(),
        buckets: z.array(tokenBucketSchema),
      })
      .strict()),
  })
  .strict();

export const agentShiftsFiltersSchema = z
  .object({
    fromAt: timestampSchema.optional(),
    toExclusiveAt: timestampSchema.optional(),
    /** Absent means all projects. */
    scope: projectScopeSchema.optional(),
    /**
     * Names one person in the caller's workspace, so the tab narrows to the
     * shifts their agents worked. Absent means everyone. An id from outside
     * the workspace is a stable not_found, the same answer the org report
     * gives.
     */
    userId: idSchema.optional(),
  })
  .strict();

/**
 * One shift: a terminal session, with the facts it attested itself.
 *
 * `project` is the tie the All Stats agents view orders by: set when the
 * shift's attribution resolved to a project, null when its time landed in the
 * default project. Optional, because the API and the dashboards deploy
 * separately, and a client from before the tie existed must keep reading
 * rows that do not carry it.
 */
export const agentShiftRowSchema = z
  .object({
    id: idSchema,
    source: agentSourceSchema,
    owner: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    model: z.string().min(1).max(200).nullable(),
    startedAt: timestampSchema,
    /** A running shift reads its last event here, never "still open". */
    endedAt: timestampSchema,
    /** Clipped to the range, rounded once per shift. */
    agentSeconds: z.number().int().nonnegative().safe(),
    /** How many commits the shift recorded; the subjects stay off this wire, because nothing renders them. */
    commitCount: z.number().int().nonnegative().safe(),
    project: z.object({ id: idSchema, name: z.string().min(1) }).strict().nullable().optional(),
  })
  .strict();

/**
 * The Agents tab's whole story: who ran agents, what those agents ran, and
 * where. `people` is everyone whose agents the range recorded, ranked by agent
 * time, and gives the dashboard's People board each person's tokens. `hourly`
 * is the same seconds over time, for the line above it. Then one group per
 * repo label the shifts named, heaviest first, the label-less group last.
 *
 * Aggregates only: a group states its totals and nothing else, and the shifts
 * behind it are a separate paged read - `GET /reports/agent-shifts/rows`,
 * keyed by `groupKey` - made when a reader actually opens one. A busy month
 * runs to thousands of shifts, and sending them all on a tab that renders
 * four numbers per group was this endpoint's whole payload.
 *
 * The roster is still not the model here: a person row is a sum over shifts,
 * not an agent, which is why it carries `shiftCount` beside its seconds. One
 * row can be four agents in a ten-hour day rather than one worker's long one,
 * and the count is what says so.
 *
 * `heldRate` is null until a commit is decided, and the client says nothing
 * rather than "pending": a rate with no decided commits is not a fact.
 */
export const agentShiftsResponseSchema = z
  .object({
    filters: agentShiftsFiltersSchema,
    /** Summed across groups, so parallel shifts legitimately exceed wall clock. */
    totalAgentSeconds: z.number().int().nonnegative().safe(),
    /**
     * Everyone whose agents the range recorded, heaviest first, computed
     * before `userId` narrows the tab so that picking a person never empties
     * the board that picked them. Summed the way the total is summed, so one
     * person's parallel agents legitimately exceed wall clock.
     */
    people: z.array(z
      .object({
        owner: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
        /**
         * The tokens this person's shifts on the board reported, summed the
         * way `tokenTotals` sums them and, like the board, for everyone
         * whoever `userId` picked. Null when none of their shifts reported
         * any - no report is not a zero. Absent when the API reads no token
         * usage, or from a server that predates it.
         */
        tokens: z
          .object({
            tokensIn: z.number().int().nonnegative().safe(),
            tokensOut: z.number().int().nonnegative().safe(),
            tokens: z.number().int().nonnegative().safe(),
          })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()),
    /**
     * Agent runtime by the hour, over the shifts this response's filters
     * selected. Per-hour resolution over an unbounded range is meaningless
     * and the series would grow with the workspace's whole history, so an
     * unbounded range yields no buckets at all - the same refusal the
     * Humans tab's series makes. `activeSeconds` and the token counters are
     * empty here because this series measures agent time alone.
     */
    hourly: z.array(hourlyBucketSchema),
    groups: z.array(z
      .object({
        /**
         * Names this group in a `GET /reports/agent-shifts/rows` request, and
         * nothing else: a repo label, or `null:<cause>` for the groups that
         * could name no codebase. Sent rather than derived so the handle a
         * client asks with is the one the server grouped by.
         */
        groupKey: z.string().min(1).max(220),
        /** A codebase's folder name, never a path; null groups the shifts that could name no codebase at all. */
        repo: repoLabelSchema.nullable(),
        /**
         * Why a null-repo group exists, so one collapsed bucket can never hide
         * several different answers: `no-working-directory` - no commit root
         * and no working directory was ever captured -
         * `home-or-temp-directory` - the shift worked in a home folder or the
         * temp tree, which name no codebase - and
         * `unidentified-run-directory` - the shift worked in a per-run
         * worktree whose repository no runtime identified. Always null on a
         * named group. Additive: an API from before it sends none.
         */
        nullCause: z.enum(["no-working-directory", "home-or-temp-directory", "unidentified-run-directory"]).nullable().optional(),
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
        /** merged / decided; null while nothing has been decided. */
        heldRate: heldRateSchema,
        /**
         * Tokens in plus out that this group's shifts reported inside the
         * range; zero when they reported none. Absent when the API reads no
         * token usage, and from an API older than the field.
         */
        tokens: z.number().int().nonnegative().safe().optional(),
      })
      // A cause explains a missing name and nothing else: a named group
      // carrying one is a contradiction, and the wire refuses it.
      .strict()
      .refine((group) => group.repo === null || group.nullCause == null)),
    /**
     * Tokens burned over the range, for the tab's bar chart. Optional, because
     * the API and the dashboards deploy separately, and a dashboard ahead of
     * its API draws no chart rather than failing the tab.
     */
    tokenChart: tokenChartSchema.optional(),
    /**
     * One row per agent runtime among the shifts the groups hold, heaviest
     * agent time first and `source` breaking a tie. Its seconds and counts
     * add up to the groups', and its `tokens` to theirs. Optional, because an
     * API older than the field sends none.
     */
    runtimes: z.array(z
      .object({
        source: agentSourceSchema,
        agentSeconds: z.number().int().nonnegative().safe(),
        shiftCount: z.number().int().nonnegative().safe(),
        tokens: z.number().int().nonnegative().safe().optional(),
      })
      .strict()).optional(),
    /**
     * The tokens the groups' shifts reported, summed the way the chart sums a
     * bar, so `tokens` is the sum of the groups' own. Stated for an unbounded
     * range too, unlike the chart. Absent when the API reads no token usage.
     */
    tokenTotals: z
      .object({
        tokensIn: z.number().int().nonnegative().safe(),
        tokensOut: z.number().int().nonnegative().safe(),
        tokens: z.number().int().nonnegative().safe(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Names the last shift a drawer already holds: the triple the rows are ordered
 * by - project-tied shifts first, then `startedAt` descending, `id` ascending
 * to break an equal instant. The fields are unique per shift and do not move
 * when a newer shift appears, which an offset cannot say: the server re-sorts
 * the group on every read, so a shift arriving at the head shifts every window
 * below it by one and an offset page then repeats a row it already served.
 *
 * `projectTied` is optional because the tie postdates the pair: a cursor from
 * a client that has never seen it reads as untied, which is the position an
 * untied row already holds in the ordering.
 */
export const agentShiftCursorSchema = z
  .object({
    startedAt: timestampSchema,
    id: idSchema,
    projectTied: z.boolean().optional(),
  })
  .strict();

/**
 * One group's shifts, newest first. Carries the same range, scope and person
 * the aggregate was read with, because the rows have to come from the same
 * selection the group totalled - a drawer opened against a different range
 * would list shifts its own head never counted.
 *
 * Paged by cursor rather than by offset. The two cursor fields are one value
 * split across a query string: half of it names no shift at all, so the wire
 * refuses the half rather than inventing a meaning for it.
 */
export const agentShiftRowsFiltersSchema = agentShiftsFiltersSchema
  .extend({
    /** A `groupKey` from the aggregate response. A key no longer in range is an empty page, not an error. */
    groupKey: z.string().min(1).max(220),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
    /** The `nextCursor` of the page before this one; absent asks for the first. */
    afterStartedAt: timestampSchema.optional(),
    afterId: idSchema.optional(),
    /**
     * The cursor's project tie, as a query string can carry it. Half of the
     * ordering the rows are read under: alone it names no shift, so it is
     * refused without the pair it belongs to.
     */
    projectTied: z.enum(["true", "false"]).optional(),
  })
  .strict()
  .refine((filters) => (filters.afterStartedAt === undefined) === (filters.afterId === undefined))
  .refine((filters) => filters.projectTied === undefined || filters.afterId !== undefined);

/**
 * One page of a group's shifts. `nextCursor` is the last row's ordering pair
 * while the group holds more, and null once it is exhausted - the only thing
 * a drawer needs to know whether to offer another page. No total travels with
 * it: the group's count is read under a range that keeps moving, so a count
 * taken one page ago cannot honestly say how many rows are still fetchable.
 */
export const agentShiftRowsResponseSchema = z
  .object({
    filters: agentShiftRowsFiltersSchema,
    shifts: z.array(agentShiftRowSchema),
    nextCursor: agentShiftCursorSchema.nullable(),
  })
  .strict();

/**
 * The filters of the live-sessions read. Sessions running right now have no
 * range, so the only narrowing is the dashboard's project scope.
 */
export const liveAgentSessionsFiltersSchema = z
  .object({
    /** Absent means all projects. */
    scope: projectScopeSchema.optional(),
  })
  .strict();

/**
 * One agent session running at the moment the read answered, with the facts a
 * live row renders. `description` is composed once, server-side, from those
 * facts alone - the runtime, the attested model, the codebase or project the
 * working directory resolved to, and how long the session has been up - so
 * the two surfaces can only ever render the same honest sentence. Nothing in
 * it is summarized or invented: every clause names a captured field.
 */
export const liveAgentSessionSchema = z
  .object({
    id: idSchema,
    source: agentSourceSchema,
    owner: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    model: z.string().min(1).max(200).nullable(),
    startedAt: timestampSchema,
    /** The session's last event, so a client can tell a live one from one about to leave the staleness window. */
    lastEventAt: timestampSchema,
    /**
     * The codebase the session works in, as a label - a name, never a path,
     * under the same rule the shifts map reads. Null when neither its working
     * directory nor its roster identity names one.
     */
    repo: repoLabelSchema.nullable(),
    /** The project the session's attribution resolved to; null when nothing did. */
    project: z.object({ id: idSchema, name: z.string().min(1) }).strict().nullable(),
    description: z.string().min(1).max(500),
    /** Working or waiting, from the session's last event that said; null when no event has said yet. */
    state: agentSessionStateSchema.nullable(),
  })
  .strict();

/**
 * Who is running agents right now, and what each one is doing. One group per
 * person with at least one running session, so a person with none is absent
 * rather than stale - absence is the honest answer for them. Heaviest first.
 */
export const liveAgentSessionsResponseSchema = z
  .object({
    people: z.array(z
      .object({
        owner: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
        sessions: z.array(liveAgentSessionSchema),
      })
      .strict()),
  })
  .strict();

/**
 * One commit captured during an agent's shift, uploaded by the desktop app.
 * `clientId` makes replays idempotent, exactly as it does for activity
 * segments. `verifiedAt` travels with a decided verification and never with
 * `pending` - rows that disagree are rejected individually, not the batch.
 */
export const shiftCommitUploadSchema = z
  .object({
    clientId: idSchema,
    source: agentSourceSchema,
    externalSessionId: z.string().min(1).max(200),
    repoRoot: z.string().min(1).max(1_000),
    branch: z.string().min(1).max(500).optional(),
    sha: z.string().regex(/^[0-9a-f]{40,64}$/),
    subject: z.string().max(500),
    authoredAt: timestampSchema,
    verification: shiftCommitVerificationSchema,
    verifiedAt: timestampSchema.optional(),
  })
  .strict();

export const shiftCommitBatchRequestSchema = z
  .object({
    commits: z.array(shiftCommitUploadSchema).min(1).max(500),
  })
  .strict();

/**
 * Per-row accepted/rejected. The reason `"unknown_session"` is retryable: the
 * commit's shift has not landed on the server yet, so the client keeps the row
 * unsynced and uploads it again next pass. Every other reason is permanent.
 */
export const shiftCommitBatchResponseSchema = z
  .object({
    accepted: z.number().int().nonnegative(),
    rejected: z.array(z.object({ clientId: idSchema, reason: z.string().min(1) }).strict()),
  })
  .strict();

/**
 * One bucket of token counters read from an agent runtime's own session logs
 * by the desktop app - usage numbers only, never a word of transcript content.
 * `clientId` names one (session, bucket, model, sidechain) tuple, and
 * `bucketStartAt` is hour-aligned. Every counter is the cumulative total for
 * that tuple, upserted monotonically: a replay, a grown restatement under the
 * same `clientId`, or a re-read of the same transcript region can only restate
 * a number upward, never add to it.
 */
export const agentUsageUploadSchema = z
  .object({
    clientId: idSchema,
    source: agentSourceSchema,
    externalSessionId: z.string().min(1).max(200),
    /** Hour-aligned start of the bucket these counters cover. */
    bucketStartAt: timestampSchema,
    model: z.string().min(1).max(200).optional(),
    sidechain: z.boolean(),
    inputTokens: z.number().int().nonnegative().safe(),
    outputTokens: z.number().int().nonnegative().safe(),
    cacheCreationInputTokens: z.number().int().nonnegative().safe(),
    cacheReadInputTokens: z.number().int().nonnegative().safe(),
  })
  .strict();

export const agentUsageBatchRequestSchema = z
  .object({
    usage: z.array(agentUsageUploadSchema).min(1).max(500),
  })
  .strict();

/**
 * Per-row accepted/rejected. The reason `"unknown_session"` is retryable: the
 * entry's shift has not landed on the server yet, so the client keeps the row
 * unsynced and uploads it again next pass. Every other reason is permanent.
 */
export const agentUsageBatchResponseSchema = z
  .object({
    accepted: z.number().int().nonnegative(),
    rejected: z.array(z.object({ clientId: idSchema, reason: z.string().min(1) }).strict()),
  })
  .strict();

export const pathMappingKindValues = ["path_prefix", "url_rule"] as const;
export const pathMappingKindSchema = z.enum(pathMappingKindValues);

// Lowercase DNS labels, hyphens allowed, with an optional "*." wildcard prefix.
const urlRuleHostPattern = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * A URL rule is a scheme-less, lowercase-host pattern over host + path whose only glob is
 * a single trailing `/*` (e.g. `github.com/acme/*`, `*.figma.com/files/*`, `quickbooks.com`).
 */
function isUrlRulePattern(pattern: string): boolean {
  if (pattern.includes("://") || /\s/.test(pattern)) return false;
  const body = pattern.endsWith("/*") ? pattern.slice(0, -2) : pattern;
  if (body.includes("?") || body.includes("#")) return false;
  const slashIndex = body.indexOf("/");
  const host = slashIndex === -1 ? body : body.slice(0, slashIndex);
  const path = slashIndex === -1 ? "" : body.slice(slashIndex + 1);
  return urlRuleHostPattern.test(host) && !path.includes("*");
}

/** URL-rule patterns share the pathPrefix column, so the rule only binds when kind says so. */
function validateMappingPattern(
  value: { kind?: "path_prefix" | "url_rule" | undefined; pathPrefix?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.kind === "url_rule" && value.pathPrefix !== undefined && !isUrlRulePattern(value.pathPrefix)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pathPrefix"],
      message: "URL rules are scheme-less lowercase host patterns with a single trailing glob.",
    });
  }
}

export const projectPathMappingSchema = z
  .object({
    id: idSchema,
    kind: pathMappingKindSchema,
    pathPrefix: z.string().min(1).max(500),
    repoUrl: z.string().nullable().optional(),
    projectId: idSchema,
  })
  .strict()
  .superRefine(validateMappingPattern);

export const pathMappingCreateRequestSchema = z
  .object({
    kind: pathMappingKindSchema.default("path_prefix"),
    pathPrefix: z.string().min(1).max(500),
    repoUrl: z.string().nullable().optional(),
    projectId: idSchema,
  })
  .strict()
  .superRefine(validateMappingPattern);

export const pathMappingUpdateRequestSchema = z
  .object({
    kind: pathMappingKindSchema.optional(),
    pathPrefix: z.string().min(1).max(500).optional(),
    repoUrl: z.string().nullable().optional(),
    projectId: idSchema.optional(),
  })
  .strict()
  .superRefine(validateMappingPattern);

export const pathMappingListResponseSchema = z
  .object({ mappings: z.array(projectPathMappingSchema) })
  .strict();

export const meStatsFiltersSchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    fromAt: timestampSchema.optional(),
    toExclusiveAt: timestampSchema.optional(),
    /**
     * Names a teammate in the caller's workspace, so the leaderboard can open
     * one member's breakdown. Absent means the caller. An id from outside the
     * workspace is a stable not_found, the same answer the org report gives.
     */
    userId: idSchema.optional(),
    /** The dashboard's project scope; absent means all projects. */
    scope: projectScopeSchema.optional(),
  })
  .strict()
  .superRefine(validateCalendarAndInstantBounds);

export const meStatsProjectSchema = z
  .object({
    project: z.object({ id: idSchema, name: z.string().min(1) }).strict(),
    durationSeconds: z.number().int().nonnegative().safe(),
    attributedSeconds: z.number().int().nonnegative().safe(),
    unattributedSeconds: z.number().int().nonnegative().safe(),
    sessionCount: z.number().int().nonnegative().safe(),
  })
  .strict();

export const meStatsAppSchema = z
  .object({
    processName: z.string(),
    durationSeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

/** Per-rule browser-span focus totals; `projectId` is null while the rule is unattributed. */
export const meStatsSiteSchema = z
  .object({
    mapping: z
      .object({
        id: idSchema,
        pattern: z.string().min(1).max(500),
        projectId: idSchema.nullable(),
      })
      .strict(),
    durationSeconds: z.number().int().nonnegative().safe(),
  })
  .strict();

/** An `agentsReportRowSchema` row scoped to one caller; `owner` is redundant here, so it drops. */
export const meStatsAgentSchema = agentsReportRowSchema.extend({
  agent: agentSchema.omit({ owner: true }),
});

export const meStatsResponseSchema = z
  .object({
    filters: meStatsFiltersSchema,
    totalDurationSeconds: z.number().int().nonnegative().safe(),
    attributedSeconds: z.number().int().nonnegative().safe(),
    unattributedSeconds: z.number().int().nonnegative().safe(),
    /** Union of this member's working intervals — never exceeds wall clock. */
    activeSeconds: z.number().int().nonnegative().safe(),
    /** Summed agent runtime; exceeding activeSeconds is leverage, not an error. */
    agentSeconds: z.number().int().nonnegative().safe(),
    concurrency: concurrencySchema,
    byAgent: z.array(agentSplitSchema),
    /** Hourly time series for the line graphs; empty when there is nothing to plot. */
    hourly: z.array(hourlyBucketSchema),
    projects: z.array(meStatsProjectSchema),
    /** Per-foreground-process totals, heaviest first; the producer sorts, the schema only validates. */
    apps: z.array(meStatsAppSchema),
    /** Per-URL-rule browser focus totals, heaviest first; the producer sorts, the schema only validates. */
    sites: z.array(meStatsSiteSchema),
    /** This caller's own agent rows, same shape as the org-wide pay-run report. */
    agents: z.array(meStatsAgentSchema),
  })
  .strict();

export const apiErrorCodeValues = [
  "validation_error",
  "invalid_credentials",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "session_already_running",
  "project_archived",
  "invalid_session_stop",
  "rate_limited",
  "internal_error",
] as const;

export const apiErrorCodeSchema = z.enum(apiErrorCodeValues);
export const apiErrorSchema = z
  .object({
    error: z
      .object({
        code: apiErrorCodeSchema,
        message: z.string().min(1),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

export type ActivitySegmentBatchRequest = z.infer<typeof activitySegmentBatchRequestSchema>;
export type ActivitySegmentBatchResponse = z.infer<typeof activitySegmentBatchResponseSchema>;
export type ActivitySegmentKind = z.infer<typeof activitySegmentKindSchema>;
export type ActivitySegmentUpload = z.infer<typeof activitySegmentUploadSchema>;
export type Device = z.infer<typeof deviceSchema>;
export type DeviceListFilters = z.infer<typeof deviceListFiltersSchema>;
export type DeviceListResponse = z.infer<typeof deviceListResponseSchema>;
export type AgentEventKind = z.infer<typeof agentEventKindSchema>;
export type AgentSessionState = z.infer<typeof agentSessionStateSchema>;
export type AgentSessionEvent = z.infer<typeof agentSessionEventSchema>;
export type AgentSessionEventBatchRequest = z.infer<typeof agentSessionEventBatchRequestSchema>;
export type AgentSessionEventBatchResponse = z.infer<typeof agentSessionEventBatchResponseSchema>;
export type AgentSource = z.infer<typeof agentSourceSchema>;
export type Agent = z.infer<typeof agentSchema>;
export type AgentStatus = z.infer<typeof agentStatusSchema>;
export type AgentsListResponse = z.infer<typeof agentsListResponseSchema>;
export type AgentPatchRequest = z.infer<typeof agentPatchRequestSchema>;
export type AgentMergeRequest = z.infer<typeof agentMergeRequestSchema>;
export type AgentPaystubFilters = z.infer<typeof agentPaystubFiltersSchema>;
export type AgentPaystubResponse = z.infer<typeof agentPaystubResponseSchema>;
export type AgentsReportFilters = z.infer<typeof agentsReportFiltersSchema>;
export type AgentsReportRow = z.infer<typeof agentsReportRowSchema>;
export type AgentsReportResponse = z.infer<typeof agentsReportResponseSchema>;
export type AgentShiftsFilters = z.infer<typeof agentShiftsFiltersSchema>;
export type AgentShiftsResponse = z.infer<typeof agentShiftsResponseSchema>;
export type AgentShiftRow = z.infer<typeof agentShiftRowSchema>;
export type AgentShiftCursor = z.infer<typeof agentShiftCursorSchema>;
export type LiveAgentSession = z.infer<typeof liveAgentSessionSchema>;
export type LiveAgentSessionsFilters = z.infer<typeof liveAgentSessionsFiltersSchema>;
export type LiveAgentSessionsResponse = z.infer<typeof liveAgentSessionsResponseSchema>;
export type AgentShiftRowsFilters = z.infer<typeof agentShiftRowsFiltersSchema>;
export type AgentShiftRowsResponse = z.infer<typeof agentShiftRowsResponseSchema>;
export type AgentsReportSort = z.infer<typeof agentsReportSortSchema>;
export type TokenTotals = z.infer<typeof tokenTotalsSchema>;
export type MeStatsAgent = z.infer<typeof meStatsAgentSchema>;
export type ShiftCommitVerification = z.infer<typeof shiftCommitVerificationSchema>;
export type ShiftCommitView = z.infer<typeof shiftCommitViewSchema>;
export type ShiftCommitUpload = z.infer<typeof shiftCommitUploadSchema>;
export type ShiftCommitBatchRequest = z.infer<typeof shiftCommitBatchRequestSchema>;
export type ShiftCommitBatchResponse = z.infer<typeof shiftCommitBatchResponseSchema>;
export type AgentUsageUpload = z.infer<typeof agentUsageUploadSchema>;
export type AgentUsageBatchRequest = z.infer<typeof agentUsageBatchRequestSchema>;
export type AgentUsageBatchResponse = z.infer<typeof agentUsageBatchResponseSchema>;
export type ApiError = z.infer<typeof apiErrorSchema>;
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;
export type CurrentSessionResponse = z.infer<typeof currentSessionResponseSchema>;
export type JoinOrganizationRequest = z.infer<typeof joinOrganizationRequestSchema>;
export type AgentSplit = z.infer<typeof agentSplitSchema>;
export type Concurrency = z.infer<typeof concurrencySchema>;
export type HourlyBucket = z.infer<typeof hourlyBucketSchema>;
export type TokenBucket = z.infer<typeof tokenBucketSchema>;
export type TokenChart = z.infer<typeof tokenChartSchema>;
export type LeaderboardEntry = z.infer<typeof leaderboardEntrySchema>;
export type ProjectDeleteRequest = z.infer<typeof projectDeleteRequestSchema>;
export type ProjectScope = z.infer<typeof projectScopeSchema>;
export type ProjectUsageResponse = z.infer<typeof projectUsageResponseSchema>;
export type ViewPreferences = z.infer<typeof viewPreferencesSchema>;
export type ViewPreferencesUpdate = z.infer<typeof viewPreferencesUpdateSchema>;
export type LeaderboardFilters = z.infer<typeof leaderboardFiltersSchema>;
export type LeaderboardResponse = z.infer<typeof leaderboardResponseSchema>;
export type WorkspaceReportFilters = z.infer<typeof workspaceReportFiltersSchema>;
export type WorkspaceHourlyBucket = z.infer<typeof workspaceHourlyBucketSchema>;
export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;
export type WorkspaceReportResponse = z.infer<typeof workspaceReportResponseSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
export type MeStatsApp = z.infer<typeof meStatsAppSchema>;
export type MeStatsFilters = z.infer<typeof meStatsFiltersSchema>;
export type MeStatsProject = z.infer<typeof meStatsProjectSchema>;
export type MeStatsResponse = z.infer<typeof meStatsResponseSchema>;
export type ObservedSessionBatchRequest = z.infer<typeof observedSessionBatchRequestSchema>;
export type ObservedSessionBatchResponse = z.infer<typeof observedSessionBatchResponseSchema>;
export type ObservedSessionUpload = z.infer<typeof observedSessionUploadSchema>;
export type Organization = z.infer<typeof organizationSchema>;
export type OrganizationResponse = z.infer<typeof organizationResponseSchema>;
export type PathMappingCreateRequest = z.infer<typeof pathMappingCreateRequestSchema>;
export type PathMappingKind = z.infer<typeof pathMappingKindSchema>;
export type PathMappingListResponse = z.infer<typeof pathMappingListResponseSchema>;
export type PathMappingUpdateRequest = z.infer<typeof pathMappingUpdateRequestSchema>;
export type ProjectCreateRequest = z.infer<typeof projectCreateRequestSchema>;
export type RepositoryChoice = z.infer<typeof repositoryChoiceSchema>;
export type RepositoryChoiceListResponse = z.infer<typeof repositoryChoiceListResponseSchema>;
export type ProjectListItem = z.infer<typeof projectListItemSchema>;
export type ProjectListResponse = z.infer<typeof projectListResponseSchema>;
export type ProjectUpdateRequest = z.infer<typeof projectUpdateRequestSchema>;
export type ProjectPathMapping = z.infer<typeof projectPathMappingSchema>;
export type ProvisionAccountRequest = z.infer<typeof provisionAccountRequestSchema>;
export type RenameOrganizationRequest = z.infer<typeof renameOrganizationRequestSchema>;
export type ReportFilters = z.infer<typeof reportFiltersSchema>;
export type ReportRow = z.infer<typeof reportRowSchema>;
export type ReportResponse = z.infer<typeof reportResponseSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type SessionStartRequest = z.infer<typeof sessionStartRequestSchema>;
export type SessionStartResponse = z.infer<typeof sessionStartResponseSchema>;
export type SessionAttribution = z.infer<typeof sessionAttributionSchema>;
export type SessionStatus = z.infer<typeof sessionStatusSchema>;
export type SessionStopRequest = z.infer<typeof sessionStopRequestSchema>;
export type SessionStopResponse = z.infer<typeof sessionStopResponseSchema>;
