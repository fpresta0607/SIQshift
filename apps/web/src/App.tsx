import { useCallback, useEffect, useRef, useState } from "react";

import {
  formatDuration,
  formatHumanDuration,
  projectAppearance,
  type AgentShiftsResponse,
  type Device,
  type LiveAgentSessionsResponse,
  type MeResponse,
  type MeStatsResponse,
  type Organization,
  type ProjectListItem,
  type ProjectScope,
  type ProjectUsageResponse,
  type ReportRow,
  type RepositoryChoice,
  type ViewPreferences,
  type WorkspaceReportResponse,
} from "@siqshift/shared";
import {
  AGENT_TIME_LIMIT_NOTE,
  HourlyGraph,
  MemberAvatar,
  MeterRowItem,
  PictureField,
  ProjectIconPicker,
  ProjectIconTile,
  QuietMark,
  RepositoryPicker,
  buildAppRows,
  buildMeterRows,
  buildProjectRows,
  formatRangeDays,
  pictureDataUrl,
  usePictures,
  type ShiftCursor,
  type ShiftPage,
} from "@siqshift/shared/ui";

import { ClientError, type Client } from "./client.js";
import { DownloadInstaller } from "./DownloadInstaller.js";
import { HelpModal } from "./HelpModal.js";
import { AuthDialog } from "./AuthDialog.js";
import { LandingPage } from "./LandingPage.js";
import { WorkspaceName } from "./WorkspaceName.js";
import { WebGLShader } from "@siqshift/shared/webgl-shader";
import {
  DashboardFilter,
  DashboardView,
  TeamViewHead,
  customRangeName,
  dayBounds,
  localDay,
  personTokensOf,
  reportedAppearance,
  type BoardSort,
  type DashboardDays,
} from "@siqshift/shared/dashboard-view";

type AppProps = { client: Client };

/// The same ranges the desktop offers, measured on the viewer's own clock.
type Range = ViewPreferences["range"];

const rangeLabels: Record<Range, string> = {
  today: "Today",
  "7d": "7d",
  "30d": "30d",
  "90d": "90d",
  all: "All time",
};

const rangeSentence: Record<Range, string> = {
  today: "Today",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  all: "All time",
};

const RANGE_OPTIONS = (Object.keys(rangeLabels) as Range[]).map((value) => ({ value, label: rangeLabels[value] }));

const rangeDays: Record<Range, number | null> = { today: 1, "7d": 7, "30d": 30, "90d": 90, all: null };

/**
 * Instant bounds on the viewer's local calendar, ending at the next local
 * midnight. Calendar-date params would be read as UTC days, which roll over
 * mid-afternoon west of Greenwich. "All time" carries no bounds.
 */
type Bounds = { fromAt: string; toExclusiveAt: string };

const rangeBounds = (range: Range, now = new Date()): Bounds | undefined => {
  const days = rangeDays[range];
  if (days === null) return undefined;
  const toExclusive = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const from = new Date(toExclusive);
  from.setDate(from.getDate() - days);
  return { fromAt: from.toISOString(), toExclusiveAt: toExclusive.toISOString() };
};

/// The range as a query string; "All time" sends no bounds at all, which is
/// how the server reads "everything".
export function rangeQuery(range: Range, now = new Date()): string {
  return boundsQuery(rangeBounds(range, now));
}

const boundsQuery = (bounds: Bounds | undefined): string =>
  bounds === undefined ? "" : `?fromAt=${encodeURIComponent(bounds.fromAt)}&toExclusiveAt=${encodeURIComponent(bounds.toExclusiveAt)}`;

/// Custom days open on the last week, today included.
const lastWeek = (): DashboardDays => {
  const today = new Date();
  return { from: localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)), to: localDay(today) };
};

/** Appends extra query parameters onto a possibly-empty range query. */
const withParams = (base: string, params: Record<string, string>): string => {
  const query = new URLSearchParams(base.replace(/^\?/, ""));
  for (const [key, value] of Object.entries(params)) query.set(key, value);
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
};

const messageFor = (error: unknown): string =>
  error instanceof ClientError ? error.message : "Something went wrong. Try again.";

/**
 * What the Today panel says when it has nothing to add up. The desktop can
 * name this machine's recording state; a browser records nothing at all, so it
 * names the one thing that would change the answer.
 */
const TODAY_EMPTY = "Nothing has been added up yet. Your hours appear here as the SIQshift app on your computers sends them in.";

/// Keeps the Today panel close to live. The desktop's five-minute upload timer
/// is a floor, not a cadence: it also uploads the moment a poll closes a
/// segment or a session (`upload_now` in monitor.rs), and a segment closes
/// every time the app in front changes, so rows land on the server as the work
/// happens. Slowing this tick to the timer would make the panel stale about
/// data the server already has.
const TODAY_REFRESH_MS = 60_000;

export const App = ({ client }: AppProps) => {
  const [booting, setBooting] = useState(true);
  const [signedIn, setSignedIn] = useState(false);
  const [justSignedUp, setJustSignedUp] = useState(false);
  const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [authError, setAuthError] = useState<string | undefined>();
  /// The picture picked on the sign-up form, sent once the account exists.
  const [signupPicture, setSignupPicture] = useState<{ bytes: Uint8Array<ArrayBuffer>; preview: string } | undefined>();
  /// Why that picture did not go up. The account stands either way.
  const [signupPictureError, setSignupPictureError] = useState<string | undefined>();

  const [scope, setScope] = useState<ProjectScope>("all");
  const [range, setRange] = useState<Range>("30d");
  // Custom days are this visit's own question: the saved preference keeps the
  // last preset, because the preferences contract has no custom range.
  const [isCustomRange, setCustomRange] = useState(false);
  const [customDays, setCustomDays] = useState<DashboardDays>(lastWeek);
  const [preferencesReady, setPreferencesReady] = useState(false);
  const [organization, setOrganization] = useState<Organization | undefined>();
  const [selfId, setSelfId] = useState<string | undefined>();
  const [selfRole, setSelfRole] = useState<MeResponse["user"]["role"] | undefined>();
  const [selfName, setSelfName] = useState<string | undefined>();
  /// Names the viewer's own picture: null without one, undefined until /me answers.
  const [selfPictureVersion, setSelfPictureVersion] = useState<string | null | undefined>();
  const [pictureBusy, setPictureBusy] = useState(false);
  const [projects, setProjects] = useState<readonly ProjectListItem[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceReportResponse | undefined>();
  const [boardSort, setBoardSort] = useState<BoardSort>("active");
  const [agentShifts, setAgentShifts] = useState<AgentShiftsResponse | undefined>();
  const [agentShiftsFailed, setAgentShiftsFailed] = useState(false);
  const [boardTokens, setBoardTokens] = useState<{ query: string; agents: AgentShiftsResponse } | undefined>();
  /// Who is running an agent right now, for the Live now card. Undefined until
  /// the first read lands, so "nothing is running" is never drawn before the
  /// server has answered.
  const [liveSessions, setLiveSessions] = useState<LiveAgentSessionsResponse | undefined>();
  const [liveSessionsFailed, setLiveSessionsFailed] = useState(false);
  const [dataError, setDataError] = useState<string | undefined>();
  const [boardFailed, setBoardFailed] = useState(false);
  /// The person the dashboard answers for, picked on its People board.
  /// Undefined is the whole team.
  const [member, setMember] = useState<{ id: string; name: string } | undefined>();
  const [memberStats, setMemberStats] = useState<MeStatsResponse | undefined>();
  const [memberFailed, setMemberFailed] = useState(false);
  /// The picked person's machines, tagged with whose they are so a late or
  /// stale read is never drawn under another name.
  const [memberMachines, setMemberMachines] = useState<{ userId: string; devices: readonly Device[] | undefined; isFailed: boolean } | undefined>();
  /// The home screen's own reading: today, for the signed-in viewer, over
  /// whichever project the filing header is pointed at. It keeps its own copy
  /// so opening a teammate's month in All stats never rewrites the day the
  /// clock above is counting.
  const [todayStats, setTodayStats] = useState<MeStatsResponse | undefined>();
  const [todayFailed, setTodayFailed] = useState(false);
  const [todayTick, setTodayTick] = useState(0);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [sessionRows, setSessionRows] = useState<readonly ReportRow[]>([]);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [sessionPage, setSessionPage] = useState(1);
  const [allStatsOpen, setAllStatsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState<string | undefined>();
  const [scopePickerOpen, setScopePickerOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectBusy, setNewProjectBusy] = useState(false);
  const [newProjectError, setNewProjectError] = useState<string | undefined>();
  const [newProjectRepositories, setNewProjectRepositories] = useState<readonly RepositoryChoice[]>([]);
  const [newProjectRepository, setNewProjectRepository] = useState<RepositoryChoice | null>(null);
  const [copied, setCopied] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | undefined>();
  const [helpOpen, setHelpOpen] = useState(false);

  const expireSession = useCallback(() => {
    setSignedIn(false);
    setMode("sign-in");
    setAuthOpen(true);
    setAuthError("Your session expired. Sign in again.");
  }, []);

  // A project filter narrows nothing in a workspace of one project, so it is
  // drawn only once the project list has loaded with a choice to make. The
  // All stats page reads the project its filter shows and All projects
  // otherwise, and never overwrites `scope`: that is the home screen's own
  // project, and the saved preference a failed or late project list must not
  // reset.
  const isProjectFilterShown = projects.length > 1;
  const statsScope: ProjectScope = isProjectFilterShown ? scope : "all";

  const scopeParams = useCallback(
    (base: string): string => (scope === "all" ? base : withParams(base, { scope })),
    [scope],
  );
  const statsScopeParams = useCallback(
    (base: string): string => (statsScope === "all" ? base : withParams(base, { scope: statsScope })),
    [statsScope],
  );
  /// The dashboard's range as a query: a preset, or the custom days.
  const statsQuery = isCustomRange ? boundsQuery(dayBounds(customDays)) : rangeQuery(range);

  // The agents' read for the person picked, as a query shared by the group
  // heads and by the rows behind them so a drawer can never ask under a
  // different range, scope or person than the head it hangs from. The team
  // sends no parameter at all, so the page keeps working against an API
  // deployed before `userId` existed: the filters schema is strict, and an
  // unknown key is a 400 that empties the agents' cards.
  const shiftsQuery = useCallback(
    (): string => statsScopeParams(
      member === undefined ? statsQuery : withParams(statsQuery, { userId: member.id }),
    ),
    [statsScopeParams, statsQuery, member],
  );

  // One page of one group's shifts, asked for when a drawer opens. Its
  // identity changes with the query behind it, which is what tells the drawers
  // their rows have gone stale.
  const loadShiftRows = useCallback(
    async (groupKey: string, after: ShiftCursor | null): Promise<ShiftPage> => {
      const result = await client.agentShiftRows(withParams(shiftsQuery(), after === null
        ? { groupKey }
        : {
          groupKey,
          afterStartedAt: after.startedAt,
          afterId: after.id,
          ...(after.projectTied === undefined ? {} : { projectTied: String(after.projectTied) }),
        }));
      return { shifts: result.shifts, nextCursor: result.nextCursor };
    },
    [client, shiftsQuery],
  );

  // On page load, trade a persisted auth cookie for a JWT before choosing
  // between the sign-in form and the dashboard — no form flash for a live session.
  useEffect(() => {
    let cancelled = false;
    void client.restoreSession().then((restored) => {
      if (cancelled) return;
      if (restored) {
        setSignedIn(true);
      } else if (new URLSearchParams(window.location.search).has("sign-in")) {
        // The password pages send people back here to sign in with the new password.
        setMode("sign-in");
        setAuthOpen(true);
        window.history.replaceState(null, "", "/");
      }
      setBooting(false);
    });
    return () => {
      cancelled = true;
    };
  }, [client]);

  // Workspaces that predate roles have no administrator at all, which locks
  // everyone out of project deletion. The first signed-in member claims the
  // role; every later call is refused by the server and ignored here.
  useEffect(() => {
    if (!signedIn) return;
    void client.claimAdmin().catch(() => undefined);
  }, [client, signedIn]);

  // Who and where: identity, workspace, projects, and the shared view state.
  // Preferences land BEFORE the first board fetch so the page opens where the
  // desktop app last was, with no flicker through the defaults.
  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    void Promise.allSettled([client.organization(), client.me(), client.projects(), client.preferences()]).then(
      ([organizationResult, meResult, projectsResult, preferencesResult]) => {
        if (cancelled) return;
        const failures = [organizationResult, meResult, projectsResult, preferencesResult]
          .flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
        if (failures.some((reason) => reason instanceof ClientError && reason.kind === "auth")) {
          expireSession();
          return;
        }
        if (organizationResult.status === "fulfilled") setOrganization(organizationResult.value.organization);
        if (meResult.status === "fulfilled") {
          setSelfId(meResult.value.user.id);
          setSelfRole(meResult.value.user.role);
          setSelfName(meResult.value.user.name);
          setSelfPictureVersion(meResult.value.user.pictureVersion ?? null);
        }
        if (projectsResult.status === "fulfilled") setProjects(projectsResult.value.projects);
        if (preferencesResult.status === "fulfilled") {
          // The unassigned scope is retired from the pickers; a stored one
          // reads as everything rather than as a blank select.
          setScope(preferencesResult.value.scope === "unassigned" ? "all" : preferencesResult.value.scope);
          setRange(preferencesResult.value.range);
        }
        setPreferencesReady(true);
        const [firstFailure] = failures;
        if (firstFailure !== undefined) setDataError(messageFor(firstFailure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, expireSession]);

  // The board, refetched whenever scope or range move. It reports its own
  // failure to the page banner and hands the message back, so a caller behind
  // an overlay that covers the banner can repeat it where it can be read.
  const boardRequest = useRef(0);
  const reloadBoard = useCallback(async (): Promise<string | undefined> => {
    boardRequest.current += 1;
    const request = boardRequest.current;
    setBoardFailed(false);
    try {
      const report = await client.workspace(statsScopeParams(statsQuery));
      if (request !== boardRequest.current) return undefined;
      setWorkspace(report);
      setDataError(undefined);
      return undefined;
    } catch (error: unknown) {
      if (request !== boardRequest.current) return undefined;
      if (error instanceof ClientError && error.kind === "auth") {
        expireSession();
        return undefined;
      }
      setBoardFailed(true);
      setWorkspace(undefined);
      const message = messageFor(error);
      setDataError(message);
      return message;
    }
  }, [client, statsQuery, statsScopeParams, expireSession]);

  useEffect(() => {
    setWorkspace(undefined);
  }, [statsQuery, statsScope]);

  useEffect(() => {
    if (!signedIn || !preferencesReady) return;
    void reloadBoard();
  }, [signedIn, preferencesReady, reloadBoard]);

  // The shared view state follows every change, last write wins. The first
  // render after preferences load must not write back what it just read.
  const preferencesDirty = useRef(false);
  useEffect(() => {
    if (!signedIn || !preferencesReady) return;
    if (!preferencesDirty.current) {
      preferencesDirty.current = true;
      return;
    }
    void client.updatePreferences({ scope, range }).catch(() => undefined);
  }, [client, signedIn, preferencesReady, scope, range]);

  // The day is asked of one workspace about one project, so moving either asks
  // a different question and the answer on screen stops being an answer. Only
  // the refresh tick below keeps last-good rows, because there nothing moved.
  useEffect(() => {
    setTodayStats(undefined);
    setTodayFailed(false);
  }, [scope, organization?.id]);

  // The home screen's day. It follows the filing header's project and nothing
  // else: the All-stats range picker used to move it, which quietly turned the
  // heading's own date into a month's total.
  useEffect(() => {
    if (!signedIn || !preferencesReady) return undefined;
    let cancelled = false;
    client.meStats(scopeParams(rangeQuery("today"))).then(
      (result) => {
        if (cancelled) return;
        setTodayStats(result);
        setTodayFailed(false);
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ClientError && error.kind === "auth") {
          expireSession();
          return;
        }
        setTodayFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, preferencesReady, scopeParams, expireSession, todayTick]);

  // A tab nobody is looking at asks nothing: the tick is skipped while the
  // document is hidden, and becoming visible asks at once, so the panel is
  // current the moment it is read rather than current all night. A tab someone
  // is reading keeps the cadence it always had.
  useEffect(() => {
    if (!signedIn) return undefined;
    const refreshWhenVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      setTodayTick((tick) => tick + 1);
    };
    const timer = window.setInterval(refreshWhenVisible, TODAY_REFRESH_MS);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [signedIn]);

  // The person the dashboard answers for: the one picked on its board, or in
  // a workspace of one, that one person, who is the whole team. Their own
  // read is what carries their totals, their chart and their apps. Only
  // while All stats is open - nobody is served by
  // fetching a teammate's year in the background.
  const soleMemberId = workspace?.members.length === 1 ? workspace.members[0]?.user.id : undefined;
  const subjectId = member?.id ?? soleMemberId;
  useEffect(() => {
    if (!signedIn || !preferencesReady || !allStatsOpen || subjectId === undefined) return undefined;
    let cancelled = false;
    setMemberStats(undefined);
    setMemberFailed(false);
    client.meStats(statsScopeParams(withParams(statsQuery, { userId: subjectId }))).then(
      (result) => {
        if (!cancelled) setMemberStats(result);
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ClientError && error.kind === "auth") {
          expireSession();
          return;
        }
        setMemberFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, preferencesReady, allStatsOpen, statsQuery, subjectId, statsScopeParams, expireSession]);

  // Which build each of the subject's machines last ran. The server refuses a
  // teammate's list to anyone but an administrator, so a member is never asked
  // and no card is drawn for them. A refusal here is never read as a lapsed
  // session: the client files a 403 as "auth", and a role that changed since
  // /me answered must cost this card, not the sign-in. A session that really
  // lapsed is caught by the subject's other reads.
  const mayReadMachines = subjectId !== undefined && (subjectId === selfId || selfRole === "admin");
  useEffect(() => {
    if (!signedIn || !preferencesReady || !allStatsOpen || subjectId === undefined || !mayReadMachines) return undefined;
    let cancelled = false;
    setMemberMachines(undefined);
    client.devices(subjectId === selfId ? undefined : subjectId).then(
      (result) => {
        if (!cancelled) setMemberMachines({ userId: subjectId, devices: result.devices, isFailed: false });
      },
      () => {
        if (!cancelled) setMemberMachines({ userId: subjectId, devices: undefined, isFailed: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, preferencesReady, allStatsOpen, subjectId, selfId, mayReadMachines]);

  // The agents' read - tokens, the token chart, the agents and the repos -
  // for the same person and range. It is blanked when the question changes,
  // so one person's tokens are never drawn under another's name.
  useEffect(() => {
    if (!signedIn || !preferencesReady || !allStatsOpen) return undefined;
    let cancelled = false;
    const boardQuery = statsScopeParams(statsQuery);
    setAgentShifts(undefined);
    setAgentShiftsFailed(false);
    client.agentShifts(shiftsQuery()).then(
      (result) => {
        if (cancelled) return;
        setAgentShifts(result);
        setBoardTokens({ query: boardQuery, agents: result });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ClientError && error.kind === "auth") {
          expireSession();
          return;
        }
        setAgentShiftsFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, preferencesReady, allStatsOpen, shiftsQuery, statsScopeParams, statsQuery, expireSession]);

  // The live view reads "now", not the range, so it follows the scope alone
  // and re-asks on the minute tick like the Today panel does - a live card
  // that only read once on open would be neither. The person picked is
  // applied at render, so going back to everyone never needs a second fetch.
  useEffect(() => {
    if (!signedIn || !preferencesReady || !allStatsOpen) return undefined;
    let cancelled = false;
    client.liveAgentSessions(statsScopeParams("")).then(
      (result) => {
        if (!cancelled) {
          setLiveSessions(result);
          setLiveSessionsFailed(false);
        }
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ClientError && error.kind === "auth") {
          expireSession();
          return;
        }
        setLiveSessionsFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, preferencesReady, allStatsOpen, statsScopeParams, todayTick, expireSession]);

  // Recent sessions load only while their drawer is open, one page at a time.
  useEffect(() => {
    if (!signedIn || !preferencesReady || !sessionsOpen) return undefined;
    let cancelled = false;
    client.report(withParams(statsScopeParams(statsQuery), { page: String(sessionPage), pageSize: "25" })).then(
      (result) => {
        if (cancelled) return;
        setSessionRows((current) => (sessionPage === 1 ? result.rows : [...current, ...result.rows]));
        setSessionTotal(result.pagination.totalRows);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [client, signedIn, preferencesReady, sessionsOpen, statsQuery, sessionPage, statsScopeParams]);

  // Reset on scope, range, or a fresh open: reopening the drawer with a page
  // counter still at 2 would append page 2's rows on top of themselves.
  useEffect(() => {
    setSessionPage(1);
    setSessionRows([]);
  }, [statsScope, statsQuery, sessionsOpen]);

  // Settings draws the viewer's picture from what /me last said, so opening it
  // asks again: a picture put up or taken down from the desktop since then
  // shows here. A picture change made here holds the read back until it lands,
  // so an answer from before the change cannot undo it.
  useEffect(() => {
    if (!settingsOpen || pictureBusy) return undefined;
    let cancelled = false;
    void client.me().then(
      ({ user }) => {
        if (!cancelled) setSelfPictureVersion(user.pictureVersion ?? null);
      },
      () => {
        // Advisory only: a failed read keeps the picture settings already shows.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, settingsOpen, pictureBusy]);

  // One overlay owns Escape at a time, innermost first, so one press closes
  // one dialog.
  useEffect(() => {
    if (!allStatsOpen && !settingsOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (settingsOpen) setSettingsOpen(false);
      else setAllStatsOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allStatsOpen, settingsOpen]);

  const submitAuth = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError(undefined);
    setSignupPictureError(undefined);
    try {
      if (mode === "sign-up") {
        const code = inviteCode.trim();
        const workspace = workspaceName.trim();
        await client.signUp({
          email,
          password,
          name: name.trim(),
          ...(code === "" ? {} : { inviteCode: code }),
          ...(code === "" && workspace !== "" ? { workspaceName: workspace } : {}),
        });
        if (signupPicture !== undefined) {
          // The account already stands, so a picture that fails to go up is
          // said on the welcome page and undoes nothing.
          await client.uploadPicture(signupPicture.bytes).catch((error: unknown) => {
            setSignupPictureError(`Your picture did not upload: ${messageFor(error)} Add it again in settings.`);
          });
        }
      } else {
        await client.signIn({ email, password });
      }
      setPassword("");
      setName("");
      setInviteCode("");
      setWorkspaceName("");
      setSignupPicture(undefined);
      setJustSignedUp(mode === "sign-up");
      setAuthOpen(false);
      setSignedIn(true);
    } catch (error: unknown) {
      setAuthError(messageFor(error));
    } finally {
      setAuthBusy(false);
    }
  };

  /// The view state that belongs to one workspace and cannot follow the viewer
  /// out of it: another team's people are not this team's people, and the ids
  /// picked from a board would go on being sent as filters the API refuses.
  /// Signing out and joining a workspace both leave the workspace behind.
  const clearWorkspaceView = (): void => {
    setWorkspace(undefined);
    setBoardFailed(false);
    setMember(undefined);
    setMemberStats(undefined);
    setMemberFailed(false);
    setMemberMachines(undefined);
    setAgentShifts(undefined);
    setAgentShiftsFailed(false);
    setBoardTokens(undefined);
    setLiveSessions(undefined);
    setLiveSessionsFailed(false);
    setSessionsOpen(false);
    setSessionRows([]);
  };

  const signOut = async (): Promise<void> => {
    await client.signOut();
    setSignedIn(false);
    setAuthOpen(false);
    setJustSignedUp(false);
    setOrganization(undefined);
    setSelfId(undefined);
    setSelfRole(undefined);
    setSelfName(undefined);
    setSelfPictureVersion(undefined);
    setProjects([]);
    setTodayStats(undefined);
    setTodayFailed(false);
    clearWorkspaceView();
    setAllStatsOpen(false);
    setSettingsOpen(false);
    setScopePickerOpen(false);
    setPreferencesReady(false);
    preferencesDirty.current = false;
    setAuthError(undefined);
  };

  const joinWorkspace = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setJoinBusy(true);
    setJoinError(undefined);
    let joined = false;
    try {
      await client.joinOrganization(joinCode.trim());
      joined = true;
      setJoinCode("");
      const refreshed = await client.organization();
      setOrganization(refreshed.organization);
      setTodayTick((tick) => tick + 1);
      clearWorkspaceView();
      // A project id never crosses workspaces, so the scope goes back to
      // everything here rather than as a side effect of the refresh below:
      // whatever fails after this point, the page stops asking the new
      // workspace about a project belonging to the old one. Moving the scope
      // is also what makes the effect that follows it reload the board, so
      // only a page already reading everything has to ask for itself - and
      // there the reload below closes over the same "all" it needs.
      const readingEverything = statsScope === "all";
      setScope("all");
      // The new workspace has its own projects; the filing header, the picker
      // and every scoped request would otherwise still name the old one's. Its
      // failure is reported but not fatal: the board was just emptied of the
      // old workspace's people and has to be asked for the new one's either
      // way, or it would claim an emptiness nothing ever measured.
      let failure: string | undefined;
      try {
        await refreshProjects();
      } catch (error: unknown) {
        failure = messageFor(error);
      }
      if (readingEverything) {
        const boardFailure = await reloadBoard();
        failure ??= boardFailure;
      }
      setSettingsError(failure);
    } catch (error: unknown) {
      // Past the join itself the code was accepted, so the panel reports what
      // went wrong; under the form it would read as a refused code.
      if (joined) setSettingsError(messageFor(error));
      else setJoinError(messageFor(error));
    } finally {
      setJoinBusy(false);
    }
  };

  const copyInviteCode = async (): Promise<void> => {
    if (organization === undefined) return;
    try {
      await navigator.clipboard.writeText(organization.inviteCode);
      setSettingsError(undefined);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      // Clipboard access can be denied; the code is on screen to copy by hand.
      // The page banner sits under this overlay, so report it in the panel.
      setSettingsError("Could not copy. Select the code and copy it manually.");
    }
  };

  const renameWorkspace = async (name: string): Promise<string | undefined> => {
    try {
      const renamed = await client.renameOrganization(name);
      setOrganization(renamed.organization);
      return undefined;
    } catch (error: unknown) {
      // A refusal is the server's to explain; a non-administrator keeps the
      // session, so this is said here rather than signing anyone out.
      return messageFor(error);
    }
  };

  /// Reports whether the scope the board reads survived the refresh. A scope
  /// naming a project the list no longer carries falls back to everything, and
  /// the effects that follow `scope` and the project count reload the board
  /// and the day themselves, so a caller must not fire its own reload against
  /// a scope that moved.
  const refreshProjects = async (): Promise<boolean> => {
    const listed = await client.projects();
    setProjects(listed.projects);
    const scopeSurvives = scope === "all" || listed.projects.some((project) => project.id === scope);
    if (!scopeSurvives) setScope("all");
    const statsScopeAfter = scopeSurvives && listed.projects.length > 1 ? scope : "all";
    return statsScopeAfter === statsScope;
  };

  /// Opens the New project box with the viewer's unclaimed repositories. The
  /// list is a suggestion: an API that cannot answer it leaves the plain box.
  const openNewProject = (): void => {
    setNewProjectOpen(true);
    client.repositoryChoices().then(
      (response) => setNewProjectRepositories(response.repositories),
      () => setNewProjectRepositories([]),
    );
  };

  const closeNewProject = (): void => {
    setNewProjectOpen(false);
    setNewProjectName("");
    setNewProjectError(undefined);
    setNewProjectRepositories([]);
    setNewProjectRepository(null);
  };

  /// Picking a repository names the project after it, and the name stays editable.
  const pickRepository = (repository: RepositoryChoice | null): void => {
    setNewProjectRepository(repository);
    if (repository !== null) setNewProjectName(repository.name.slice(0, 80));
  };

  /// Creates a project and points the dashboard at it, which is the only
  /// reason to make one from the filing header. A picked repository is
  /// created with it as the project's folder link.
  const createProject = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmed = newProjectName.trim();
    if (newProjectBusy || trimmed === "") return;
    setNewProjectBusy(true);
    setNewProjectError(undefined);
    try {
      const created = await client.createProject(trimmed, newProjectRepository?.repoKey);
      await refreshProjects();
      closeNewProject();
      setScope(created.id);
      setScopePickerOpen(false);
    } catch (error: unknown) {
      setNewProjectError(messageFor(error));
    } finally {
      setNewProjectBusy(false);
    }
  };

  /// Puts up or takes down the viewer's own picture, then rereads the board so
  /// every row shows the change.
  const changePicture = async (change: () => Promise<MeResponse>): Promise<void> => {
    setPictureBusy(true);
    setSettingsError(undefined);
    try {
      const { user } = await change();
      setSelfPictureVersion(user.pictureVersion ?? null);
      setSettingsError(await reloadBoard());
    } catch (error: unknown) {
      setSettingsError(messageFor(error));
    } finally {
      setPictureBusy(false);
    }
  };

  // Each member's picture, read once per version, and asked for again on the
  // next tick after a read fails. The viewer's own rides along so settings can
  // show it before the board has loaded.
  const pictureOf = usePictures(
    [
      ...workspace?.members.map((entry) => entry.user) ?? [],
      ...selfId === undefined ? [] : [{ id: selfId, pictureVersion: selfPictureVersion }],
    ],
    client.memberPicture,
    todayTick,
  );

  if (booting) {
    return (
      <main className="shell auth-shell">
        <WebGLShader />
      </main>
    );
  }

  if (!signedIn) {
    const isSignUp = mode === "sign-up";
    return (
      <>
        <LandingPage onAuth={nextMode => {
          setMode(nextMode);
          setAuthError(undefined);
          setPassword("");
          setAuthOpen(true);
        }} />
        {authOpen && <AuthDialog busy={authBusy} onClose={() => { setAuthOpen(false); setPassword(""); setAuthError(undefined); }}>
          <p className="eyebrow">SIQshift</p>
          <h2 id="auth-title">{isSignUp ? "Create your account" : "Sign in"}</h2>
          <p className="subtle" id="auth-description">
            {isSignUp
              ? "Enter a teammate's invite code to join their workspace, or leave it blank to start your own."
              : "Welcome back. Your workspace is ready."}
          </p>
          {authError && <p className="error" role="alert">{authError}</p>}
          <form onSubmit={submitAuth} aria-busy={authBusy}>
            {isSignUp && (
              <PictureField
                picture={signupPicture?.preview}
                hasPicture={signupPicture !== undefined}
                hint="Optional. JPG, PNG or WebP. You can change it later."
                isBusy={authBusy}
                onPick={(bytes) => {
                  setSignupPicture({ bytes, preview: pictureDataUrl(bytes, "image/jpeg") });
                  setAuthError(undefined);
                }}
                onRemove={() => setSignupPicture(undefined)}
                onError={setAuthError}
              />
            )}
            {isSignUp && (
              <label>Name<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" autoFocus required /></label>
            )}
            <label>Email<input value={email} onChange={(event) => setEmail(event.target.value)} type="email" autoComplete="email" autoFocus={!isSignUp} required /></label>
            <label>Password
              <input
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                type="password"
                autoComplete={isSignUp ? "new-password" : "current-password"}
                minLength={isSignUp ? 8 : undefined}
                required
              />
            </label>
            {isSignUp && (
              <label>Invite code <span className="optional">optional</span>
                <input value={inviteCode} onChange={(event) => setInviteCode(event.target.value)} autoComplete="off" spellCheck={false} />
              </label>
            )}
            {isSignUp && inviteCode.trim() === "" && (
              <label>Workspace name <span className="optional">optional</span>
                <input value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} autoComplete="organization" placeholder="You're starting a new workspace" maxLength={80} />
              </label>
            )}
            <button className="primary" type="submit" disabled={authBusy}>
              {authBusy ? "Working…" : isSignUp ? "Create account" : "Sign in"}
            </button>
          </form>
          {!isSignUp && <a className="link" href="/forgot-password">Forgot password?</a>}
          <button className="link" type="button" disabled={authBusy} onClick={() => { setMode(isSignUp ? "sign-in" : "sign-up"); setAuthError(undefined); setPassword(""); }}>
            {isSignUp ? "Already have an account? Sign in" : "New here? Create an account"}
          </button>
        </AuthDialog>}
      </>
    );
  }

  if (justSignedUp) {
    return (
      <main className="shell welcome-shell">
        <WebGLShader />
        <section className="welcome" aria-labelledby="welcome-title">
          <p className="eyebrow">You're in</p>
          <h1 id="welcome-title" className="welcome-title">One last thing — the app.</h1>
          <p className="hero-sub">
            SIQshift tracks time from your desktop. Download the app, sign in with this account,
            and your hours show up on the dashboard.
          </p>
          {signupPictureError !== undefined && <p className="error" role="alert">{signupPictureError}</p>}
          <DownloadInstaller placement="hero" />
          <button className="link" type="button" onClick={() => setJustSignedUp(false)}>
            Skip to your dashboard
          </button>
        </section>
      </main>
    );
  }

  const boardHasTime = workspace !== undefined
    && (workspace.activeSeconds > 0 || workspace.agentSeconds > 0 || workspace.projects.length > 0);
  const boardAgents = boardTokens?.query === statsScopeParams(statsQuery) ? boardTokens.agents : undefined;
  const boardMembers = (workspace?.members ?? [])
    .map((entry) => ({
      id: entry.user.id,
      rank: entry.rank,
      name: entry.user.name,
      picture: pictureOf(entry.user),
      activeSeconds: entry.activeSeconds,
      agentSeconds: entry.agentSeconds,
      tokens: personTokensOf(boardAgents, entry.user.id),
      isSelf: entry.user.id === selfId,
    }));
  const appearanceOf = (projectId: string) => reportedAppearance(workspace?.projects ?? [], projects, projectId);
  const subjectEntry = workspace?.members.find((entry) => entry.user.id === subjectId);
  const subject = subjectId === undefined
    ? undefined
    : {
      id: subjectId,
      name: subjectEntry?.user.name ?? member?.name ?? "",
      picture: pictureOf(subjectEntry?.user ?? { id: subjectId }),
      isSelf: subjectId === selfId,
    };
  const dashboardTime = subjectId === undefined
    ? workspace === undefined
      ? undefined
      : {
        activeSeconds: workspace.activeSeconds,
        agentSeconds: workspace.agentSeconds,
        hourly: workspace.hourly,
      }
    : memberFailed
      ? "Could not load this person's hours for this range."
      : memberStats === undefined
      ? undefined
      : {
        activeSeconds: memberStats.activeSeconds,
        agentSeconds: memberStats.agentSeconds,
        hourly: memberStats.hourly,
        appRows: buildAppRows(memberStats.apps),
      };
  const statsBounds = isCustomRange ? dayBounds(customDays) : rangeBounds(range);
  const filterProjects = projects.map((project) => ({
    id: project.id,
    name: project.name,
    appearance: appearanceOf(project.id),
    firstDay: localDay(new Date(project.createdAt)),
  }));
  const rangeName = isCustomRange
    ? customRangeName(customDays, filterProjects.find((project) => project.id === statsScope)?.firstDay)
    : rangeSentence[range];
  const rangeSubtitle = statsBounds === undefined
    ? rangeName
    : `${rangeName} · ${formatRangeDays(statsBounds.fromAt, statsBounds.toExclusiveAt)}`;

  // Where the dashboard is pointed. The desktop's header names the project its
  // recording files under; a browser records nothing, so the same line names
  // the project everything below is read for.
  const scopeProject = scope === "all" ? undefined : projects.find((project) => project.id === scope);
  const scopeName = scope === "all" ? "All projects" : scopeProject?.name ?? "Unknown project";

  const todayTotalSeconds = todayStats?.totalDurationSeconds ?? 0;
  const todayProjectRows = buildProjectRows(todayStats?.projects ?? []).map((row) => ({
    ...row,
    color: projects.find((project) => project.id === row.projectId)?.color ?? null,
    share: todayTotalSeconds === 0 ? 0 : Math.round((row.durationSeconds / todayTotalSeconds) * 100),
  }));
  const todayMeterRows = buildMeterRows(todayStats?.apps ?? []);
  // The app rows measure time spent in front of something; the day's total is
  // session wall-clock, which also counts the gaps too short to end a stretch.
  // The two were never going to be equal, so the difference gets a row of its
  // own rather than reading as a column that quietly does not add up.
  const foregroundSeconds = todayMeterRows.reduce((sum, row) => sum + row.durationSeconds, 0);
  const quietSeconds = Math.max(0, todayTotalSeconds - foregroundSeconds);

  return (
    <main className="shell">
      <WebGLShader />
      <header className="masthead">
        <div>
          <p className="eyebrow">SIQshift</p>
          <h1>{organization?.name ?? "Your workspace"}</h1>
        </div>
        <div className="masthead-actions">
          <DownloadInstaller />
          <button
            className="ghost help-button"
            type="button"
            aria-label="Settings"
            title="Settings"
            onClick={() => { setSettingsError(undefined); setSettingsOpen(true); }}
          >
            ⚙
          </button>
        </div>
      </header>

      <div className="screen">
        {dataError && <p className="error" role="alert">{dataError}</p>}

        {/* Where the time is read from, named in words rather than hidden
            behind an icon: the workspace, then the project, then a plain link
            to change it. */}
        <div className="filing-header">
          <p className="filing-where" data-testid="filing-where">
            {organization && <span className="filing-org">{organization.name}</span>}
            <span className="filing-project">
              <span
                className="project-dot"
                aria-hidden="true"
                style={scopeProject?.color == null ? undefined : { background: scopeProject.color }}
              />
              {scopeName}
            </span>
          </p>
          <button
            className="filing-change"
            type="button"
            data-testid="filing-change"
            aria-expanded={scopePickerOpen}
            onClick={() => setScopePickerOpen((open) => !open)}
          >
            {scopePickerOpen ? "Done" : "Change"}
          </button>
        </div>

        {/* The clock and nothing else: a label, and the day's total under it. */}
        <section className="hero card recording-card" aria-labelledby="recording-heading">
          <h2 id="recording-heading" className="hero-title">
            {new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}
          </h2>
          {/* A day nothing has answered for yet reads as a dash: 00:00:00 is a
              claim about the hours, and no one has made it. */}
          <output className="elapsed" data-testid="elapsed-time" aria-label="Time recorded today">
            {todayStats === undefined ? "-" : formatDuration(todayStats.totalDurationSeconds)}
          </output>
          <p className="subtle hero-note">
            Recorded for you by the SIQshift app on your computers. There is nothing to start here.
          </p>
          {scopePickerOpen && (
            <div className="filing-picker">
              {/* One project at a time, so this is a radio group wearing a
                  tick rather than a row of checkboxes that could imply two. */}
              <div className="project-picker" role="radiogroup" aria-label="Show time from" data-testid="project-picker">
                <button
                  type="button"
                  role="radio"
                  aria-checked={scope === "all"}
                  className="project-choice"
                  onClick={() => { setScope("all"); setScopePickerOpen(false); }}
                >
                  <span className="project-tick" aria-hidden="true">{scope === "all" ? "✓" : ""}</span>
                  All projects
                </button>
                {projects.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    role="radio"
                    aria-checked={scope === project.id}
                    className="project-choice"
                    onClick={() => { setScope(project.id); setScopePickerOpen(false); }}
                  >
                    <span className="project-tick" aria-hidden="true">{scope === project.id ? "✓" : ""}</span>
                    {project.name}
                  </button>
                ))}
              </div>
              {newProjectOpen ? (
                <form className="new-project-form" onSubmit={createProject}>
                  <label>New project name<input value={newProjectName} onChange={(event) => setNewProjectName(event.target.value)} maxLength={80} placeholder="e.g. Client work" autoComplete="off" required /></label>
                  <RepositoryPicker
                    repositories={newProjectRepositories}
                    query={newProjectName}
                    picked={newProjectRepository}
                    isBusy={newProjectBusy}
                    onPick={pickRepository}
                  />
                  {newProjectError && <p className="error" role="alert">{newProjectError}</p>}
                  <div className="new-project-actions">
                    <button className="primary" type="submit" disabled={newProjectBusy || newProjectName.trim() === ""}>{newProjectBusy ? "Creating…" : "Create project"}</button>
                    <button className="ghost" type="button" disabled={newProjectBusy} onClick={closeNewProject}>Cancel</button>
                  </div>
                </form>
              ) : (
                <button className="new-project-trigger" type="button" onClick={openNewProject}>New project…</button>
              )}
            </div>
          )}
        </section>

        {/* The main surface below the clock: where today's time went, grouped
            by the projects it was filed under, then by app. Everything
            historical lives behind "All stats" at the bottom. */}
        <section className="session-stats card" aria-labelledby="today-panel-title">
          <div className="panel-head">
            <h2 id="today-panel-title">Today</h2>
          </div>
          {todayFailed && todayMeterRows.length === 0 && todayProjectRows.length === 0 && (
            <p className="error" role="alert">Could not load today's hours.</p>
          )}
          {todayMeterRows.length === 0 && todayProjectRows.length === 0 ? (
            todayFailed ? undefined : todayStats === undefined
              ? <p className="subtle" role="status">Loading hours…</p>
              : <p className="subtle" data-testid="today-panel-empty">{TODAY_EMPTY}</p>
          ) : (
            <>
              {todayProjectRows.length > 0 && (
                <ul className="meter-list" data-testid="project-list">
                  {todayProjectRows.map((row) => (
                    <li key={row.projectId} className="meter-row">
                      <span
                        className="project-dot"
                        aria-hidden="true"
                        style={row.color === null ? undefined : { background: row.color }}
                      />
                      <span className="meter-name">{row.name}</span>
                      <span
                        className="meter-bar"
                        aria-hidden="true"
                        style={{ "--share": `${row.share}%` } as React.CSSProperties}
                      />
                      <span className="meter-duration">{formatHumanDuration(row.durationSeconds)}</span>
                    </li>
                  ))}
                </ul>
              )}
              {todayMeterRows.length > 0 && (
                <ul className="meter-list meter-apps" data-testid="session-app-list">
                  {todayMeterRows.map((row) => <MeterRowItem key={row.key} row={row} />)}
                  {quietSeconds >= 60 && (
                    <li className="meter-row" data-testid="quiet-row">
                      <QuietMark />
                      <span className="meter-name">Quiet time</span>
                      <span aria-hidden="true" />
                      <span className="meter-duration">{formatHumanDuration(quietSeconds)}</span>
                    </li>
                  )}
                </ul>
              )}
              <HourlyGraph
                buckets={todayStats?.hourly ?? []}
                personLabel="You"
              />
            </>
          )}
        </section>

        {/* The two ways out of this screen, kept to the foot of it: neither is
            what the page is for. */}
        <div className="screen-foot">
          <button
            className="foot-button"
            type="button"
            onClick={() => setAllStatsOpen(true)}
            data-testid="all-stats-trigger"
          >
            All stats
          </button>
          <button
            className="foot-button is-icon"
            type="button"
            aria-label="How SIQshift works"
            title="How SIQshift works"
            onClick={() => setHelpOpen(true)}
          >
            ⓘ
          </button>
        </div>
      </div>

      {allStatsOpen && (
        <div className="modal-overlay" onClick={() => setAllStatsOpen(false)}>
          <section
            className="today-card card modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="all-stats-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="tv">
              <h2 id="all-stats-title" className="visually-hidden">All stats</h2>
              <TeamViewHead title={organization?.name ?? "Your workspace"} subtitle={rangeSubtitle}>
                <DashboardFilter
                  presets={RANGE_OPTIONS}
                  range={isCustomRange ? "custom" : range}
                  onRange={(next) => {
                    setCustomRange(next === "custom");
                    if (next !== "custom") setRange(next);
                  }}
                  days={customDays}
                  onDays={setCustomDays}
                  projects={isProjectFilterShown ? filterProjects : undefined}
                  project={statsScope}
                  onProject={setScope}
                />
                <button className="tv-close" type="button" aria-label="Close all stats" onClick={() => setAllStatsOpen(false)}>✕</button>
              </TeamViewHead>

              {/* The server's reports as given. A board row is also the
                  picker: whoever is picked is whom every card answers for. */}
              {boardFailed ? (
                <p className="subtle">Could not load hours for this range.</p>
              ) : workspace === undefined ? (
                <p className="subtle" role="status">Loading hours…</p>
              ) : (
                <DashboardView
                  subject={subject}
                  time={dashboardTime}
                  agents={agentShiftsFailed
                    ? "Could not load the agents for this range."
                    : agentShifts === undefined
                      ? undefined
                      : {
                        tokenTotals: agentShifts.tokenTotals,
                        tokenChart: agentShifts.tokenChart,
                        runtimes: agentShifts.runtimes,
                        repos: { groups: agentShifts.groups, loadShifts: loadShiftRows },
                      }}
                  people={boardMembers}
                  boardSort={boardSort}
                  onBoardSort={setBoardSort}
                  onSelectPerson={(picked) => setMember(picked === undefined ? undefined : { id: picked.id, name: picked.name })}
                  boardNotes={[
                    ...boardHasTime
                      ? []
                      : [statsScope === "all"
                        ? "No recorded time in this range yet. Install the desktop app and it records on its own."
                        : "Nothing recorded here in this range. Pick another range, or All projects."],
                    ...boardMembers.length > 1 && member === undefined ? ["Select a teammate to explore their work."] : [],
                  ]}
                  live={{
                    people: liveSessions === undefined || subjectId === undefined
                      ? liveSessions?.people
                      : liveSessions.people.filter((person) => person.owner.id === subjectId),
                    isFailed: liveSessionsFailed,
                  }}
                  machines={mayReadMachines
                    ? memberMachines?.userId === subjectId ? memberMachines : { devices: undefined, isFailed: false }
                    : undefined}
                />
              )}

              <p className="tv-foot" data-testid="agent-time-limit">{AGENT_TIME_LIMIT_NOTE}</p>

              {/* History lives out of the main scroll, one page at a time. */}
              <details
                className="sessions-card"
                open={sessionsOpen}
                onToggle={(event) => setSessionsOpen((event.target as HTMLDetailsElement).open)}
              >
                <summary>Recent sessions{sessionTotal > 0 ? ` (${sessionTotal})` : ""}</summary>
                {sessionRows.length === 0 ? (
                  <p className="subtle">Nothing recorded in this range.</p>
                ) : (
                  <>
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Member</th>
                          <th scope="col">Project</th>
                          <th scope="col">Started</th>
                          <th scope="col" className="numeric">Duration</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sessionRows.map((row) => (
                          <tr key={row.id}>
                            <td>{row.user.name}</td>
                            <td>{row.project.name}</td>
                            <td>{new Date(row.startedAt).toLocaleString()}</td>
                            <td className="numeric hours">{formatHumanDuration(row.durationSeconds)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {sessionRows.length < sessionTotal && (
                      <button className="ghost" type="button" onClick={() => setSessionPage((page) => page + 1)}>
                        Show more
                      </button>
                    )}
                  </>
                )}
              </details>
            </div>
          </section>
        </div>
      )}

      {settingsOpen && (
        <div className="modal-overlay" onClick={() => setSettingsOpen(false)}>
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-title"
            className="card modal settings-panel"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="panel-head">
              <h2 id="settings-title">Settings</h2>
              <button className="ghost modal-close" type="button" aria-label="Close settings" onClick={() => setSettingsOpen(false)}>✕</button>
            </div>

            {/* This overlay covers the page banner, so whatever the page has
                to report is repeated here while it is open. */}
            {(settingsError ?? dataError) && (
              <p className="error" role="alert">{settingsError ?? dataError}</p>
            )}

            {/* Collapsible groups keep the panel scannable; native
                details/summary so there is no tab machinery to maintain. */}
            <details className="settings-group" open>
              <summary>Recording</summary>
              <p className="subtle">
                Recording happens in the SIQshift app on each computer, so its switches — the
                consent toggle, the quiet-minutes limit, and which AI tools are connected — live
                there. This page only reads what those computers sent.
              </p>
              <DownloadInstaller />
              <button
                className="link privacy-open"
                type="button"
                onClick={() => { setSettingsOpen(false); setHelpOpen(true); }}
              >
                See exactly what&apos;s recorded — and what never is
              </button>
            </details>

            {selfId !== undefined && (
              <details className="settings-group">
                <summary>Profile picture</summary>
                <PictureField
                  picture={pictureOf({ id: selfId, pictureVersion: selfPictureVersion })}
                  hasPicture={selfPictureVersion != null}
                  fallback={<MemberAvatar id={selfId} name={selfName ?? "You"} />}
                  hint="JPG, PNG or WebP. Your team sees it beside your name."
                  isBusy={pictureBusy}
                  onPick={(bytes) => void changePicture(() => client.uploadPicture(bytes))}
                  onRemove={() => void changePicture(() => client.removePicture())}
                  onError={setSettingsError}
                />
              </details>
            )}

            <ProjectsGroup client={client} projects={projects} onChanged={() => {
              // The day names its projects from its own response, so it has to
              // be reread or the card keeps calling a renamed project the old name.
              setTodayTick((tick) => tick + 1);
              void refreshProjects()
                .then((scopeSurvives) => (scopeSurvives ? reloadBoard() : undefined))
                .then((failure) => setSettingsError(failure))
                .catch((error: unknown) => setSettingsError(messageFor(error)));
            }} />

            {organization && (
              <details className="settings-group">
                <summary>Team</summary>
                <WorkspaceName name={organization.name} onRename={renameWorkspace} />
                <p className="subtle">
                  This workspace is your team. Anyone who enters this code joins it, whatever their
                  email domain.
                </p>
                <div className="team-code-row">
                  <code className="invite-code" data-testid="invite-code">{organization.inviteCode}</code>
                  <button className="ghost" type="button" onClick={() => void copyInviteCode()}>{copied ? "Copied" : "Copy code"}</button>
                </div>
                <form className="join-form" onSubmit={joinWorkspace}>
                  <label className="team-join-label">
                    Their invite code
                    <input
                      value={joinCode}
                      onChange={(event) => setJoinCode(event.target.value)}
                      placeholder="Join another team: ABCDE-FGHJK"
                      autoComplete="off"
                      spellCheck={false}
                      required
                    />
                  </label>
                  <button className="primary" type="submit" disabled={joinBusy || joinCode.trim() === ""}>
                    {joinBusy ? "Joining…" : "Join this team"}
                  </button>
                </form>
                {joinError && <p className="error" role="alert">{joinError}</p>}
              </details>
            )}

            <button className="link" type="button" onClick={() => void signOut()}>Sign out</button>
          </section>
        </div>
      )}

      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} />
    </main>
  );
};

type ProjectsGroupProps = {
  client: Client;
  projects: readonly ProjectListItem[];
  onChanged: () => void;
};

/** Rename, create, and the guarded delete: the whole management surface. */
const ProjectsGroup = ({ client, projects, onChanged }: ProjectsGroupProps) => {
  const [error, setError] = useState<string | undefined>();
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | undefined>();
  const [renameDraft, setRenameDraft] = useState("");
  const [picking, setPicking] = useState<ProjectListItem | undefined>();
  const [deleting, setDeleting] = useState<{ project: ProjectListItem; usage: ProjectUsageResponse } | undefined>();
  const [reassignTo, setReassignTo] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const act = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onChanged();
    } catch (actionError: unknown) {
      setError(messageFor(actionError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="settings-group">
      <summary>Projects</summary>
      {error && <p className="error" role="alert">{error}</p>}
      {picking !== undefined ? (
        <ProjectIconPicker
          projectName={picking.name}
          appearance={projectAppearance({ id: picking.id, isDefault: picking.isDefault, icon: picking.icon, color: picking.color })}
          isBusy={busy}
          onCancel={() => setPicking(undefined)}
          onSave={(appearance) => {
            void act(async () => {
              await client.updateProject(picking.id, appearance);
              setPicking(undefined);
            });
          }}
        />
      ) : deleting === undefined ? (
        <>
          <ul className="manage-list" data-testid="project-manage-list">
            {projects.map((project) => (
              <li key={project.id} className="manage-row">
                {renamingId === project.id ? (
                  <form
                    className="manage-rename"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const trimmed = renameDraft.trim();
                      if (trimmed === "") return;
                      void act(async () => {
                        await client.updateProject(project.id, { name: trimmed });
                        setRenamingId(undefined);
                      });
                    }}
                  >
                    <label>
                      <span className="visually-hidden">New name for {project.name}</span>
                      <input value={renameDraft} onChange={(event) => setRenameDraft(event.target.value)} maxLength={80} required />
                    </label>
                    <button type="submit" disabled={busy}>Save</button>
                    <button type="button" onClick={() => setRenamingId(undefined)}>Cancel</button>
                  </form>
                ) : (
                  <>
                    <span className="manage-name">
                      <ProjectIconTile appearance={projectAppearance({ id: project.id, isDefault: project.isDefault, icon: project.icon, color: project.color })} />
                      {project.name}
                      {project.isDefault && <span className="you-tag"> default</span>}
                    </span>
                    <span className="manage-actions">
                      <button type="button" disabled={busy} onClick={() => setPicking(project)}>Change icon</button>
                      <button type="button" disabled={busy} onClick={() => { setRenamingId(project.id); setRenameDraft(project.name); }}>Rename</button>
                      {!project.isDefault && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            // A read, not a mutation: opening the dialog must
                            // not refetch the whole board.
                            setBusy(true);
                            setError(undefined);
                            void client.projectUsage(project.id).then(
                              (usage) => {
                                setBusy(false);
                                // An empty project has nothing to guard: it
                                // goes on the click. Only recorded time needs
                                // the ask.
                                if (usage.sessionCount === 0 && usage.agentSessionCount === 0 && usage.agentCount === 0) {
                                  void act(() => client.deleteProject(project.id, { reassignTo: null }));
                                  return;
                                }
                                setDeleting({ project, usage });
                                setReassignTo("");
                              },
                              (usageError: unknown) => {
                                setError(messageFor(usageError));
                                setBusy(false);
                              },
                            );
                          }}
                        >
                          Delete
                        </button>
                      )}
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
          <form
            className="manage-create"
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                await client.createProject(newName.trim());
                setNewName("");
              });
            }}
          >
            <label>
              <span className="visually-hidden">New project name</span>
              <input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="New project…" maxLength={80} required />
            </label>
            <button className="ghost" type="submit" disabled={busy}>Create</button>
          </form>
        </>
      ) : (
        <div className="manage-delete" data-testid="project-delete-confirm">
          <p>
            Deleting <strong>{deleting.project.name}</strong> takes with it{" "}
            <strong>{deleting.usage.sessionCount} sessions</strong> ({formatHumanDuration(deleting.usage.durationSeconds)})
            and {deleting.usage.agentSessionCount} agent sessions, unless they move first.
          </p>
          {deleting.usage.agentCount > 0 && (
            <p className="subtle">
              {deleting.usage.agentCount} roster {deleting.usage.agentCount === 1 ? "agent moves" : "agents move"} with it,
              or retires where another agent already works the destination.
            </p>
          )}
          <label>
            What happens to its sessions?
            <select value={reassignTo} onChange={(event) => setReassignTo(event.target.value)}>
              <option value="">Delete them with the project</option>
              {projects.filter((project) => project.id !== deleting.project.id).map((project) => (
                <option key={project.id} value={project.id}>Move to {project.name}</option>
              ))}
            </select>
          </label>
          <div className="manage-actions">
            <button
              className="ghost is-danger"
              type="button"
              disabled={busy}
              onClick={() => void act(async () => {
                await client.deleteProject(deleting.project.id, { reassignTo: reassignTo === "" ? null : reassignTo });
                setDeleting(undefined);
              })}
            >
              Delete {deleting.project.name}
            </button>
            <button className="ghost" type="button" disabled={busy} onClick={() => setDeleting(undefined)}>Cancel</button>
          </div>
        </div>
      )}
    </details>
  );
};
