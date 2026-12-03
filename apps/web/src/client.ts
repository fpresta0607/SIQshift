import type {
  AgentShiftRowsResponse,
  AgentShiftsResponse,
  DeviceListResponse,
  LiveAgentSessionsResponse,
  MeResponse,
  MeStatsResponse,
  OrganizationResponse,
  ProjectAppearance,
  ProjectDeleteRequest,
  ProjectListItem,
  ProjectListResponse,
  ProjectUsageResponse,
  ReportResponse,
  RepositoryChoiceListResponse,
  ViewPreferences,
  ViewPreferencesUpdate,
  WorkspaceReportResponse,
} from "@siqshift/shared";

/**
 * Talks to Neon Auth and the SIQshift API from the browser.
 *
 * Neon Auth keeps its session in a cookie on its own host, so every auth call
 * sends credentials cross-origin. The short-lived JWT it hands back is what the
 * API accepts, and it is held in memory only — never localStorage, where any
 * script on the page could read it.
 */
export type ClientErrorKind = "auth" | "validation" | "transient" | "unknown";

export class ClientError extends Error {
  public constructor(public readonly kind: ClientErrorKind, message: string) {
    super(message);
    this.name = "ClientError";
  }
}

export interface ClientConfig {
  authBaseUrl: string | undefined;
  apiBaseUrl: string | undefined;
  fetch?: typeof globalThis.fetch;
}

export interface Credentials {
  email: string;
  password: string;
}

export interface SignUpInput extends Credentials {
  name: string;
  inviteCode?: string;
  /** Names the workspace this account starts; ignored when an invite code joins one instead. */
  workspaceName?: string;
}

/**
 * Maps a status onto a message. The server states its own reason for the
 * cases that carry one - a duplicate project name, a project that refuses to
 * be deleted - so those are read from the body rather than guessed at from a
 * status the invite flow also uses.
 */
function classify(status: number, serverMessage?: string): ClientError {
  if (status === 401) return new ClientError("auth", "Your session expired. Sign in again.");
  if (status === 403) return new ClientError("auth", serverMessage ?? "You do not have permission to do that.");
  if (status === 404) {
    return new ClientError("validation", serverMessage ?? "That invite code does not match a workspace.");
  }
  if (status === 409) {
    return new ClientError(
      "validation",
      serverMessage ?? "This account already recorded time here, so it cannot move. Ask an admin, or use a fresh account.",
    );
  }
  // Nobody composes these requests by hand, so a refused one is never something
  // the reader mistyped: it is this page and the API disagreeing about the
  // request shape. Say that, and name the one thing a reader can actually do.
  if (status === 400 || status === 422) {
    return new ClientError(
      "validation",
      "The server would not accept that request. This page and the server may be running different versions. Reload, and tell an admin if it keeps happening.",
    );
  }
  if (status >= 500) return new ClientError("transient", "The server is unavailable. Try again shortly.");
  return new ClientError("unknown", "That request did not complete.");
}

/**
 * The API's own sentence for this failure, when it sent one. Project CRUD
 * refuses for reasons only the server knows ("A project with that name
 * already exists"), and reprinting the invite flow's copy over those would
 * tell the reader something untrue.
 */
async function apiErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const { error } = body as { error?: { message?: unknown } };
      return typeof error?.message === "string" ? error.message : undefined;
    }
  } catch {
    // A body that will not parse tells us nothing; the status stands alone.
  }
  return undefined;
}

/**
 * Neon Auth's own refusals, which are not this app's contract with its API.
 * `classify` reads a 400 as a version skew because the API's filters are
 * `.strict()` and nobody composes those requests by hand, so a refused one
 * really is the two halves disagreeing. The sign-in form is the opposite case:
 * its 400 is the auth service reading the address typed into the box. Sharing
 * `classify` here told a reader who dropped the `.com` off their email to
 * reload the page and go find an admin, and left the real fault - a typo they
 * could see - unsaid.
 */
function classifyAuth(status: number, code?: string): ClientError {
  if (status === 401 || status === 403) return new ClientError("auth", "Incorrect email or password.");
  if (status === 400 || status === 422) {
    if (code === "INVALID_TOKEN") {
      return new ClientError("auth", "This reset link has expired or was already used.");
    }
    if (code === "USER_ALREADY_EXISTS") {
      return new ClientError("validation", "That email already has an account. Sign in instead.");
    }
    if (code === "PASSWORD_TOO_SHORT") {
      return new ClientError("validation", "Choose a password of at least 8 characters.");
    }
    if (code === "PASSWORD_TOO_LONG") {
      return new ClientError("validation", "Choose a password of at most 128 characters.");
    }
    if (code === "INVALID_EMAIL") {
      return new ClientError("validation", "That does not look like an email address. Check it and try again.");
    }
    return new ClientError("validation", "The sign-in service would not accept those details. Check them and try again.");
  }
  if (status === 429) return new ClientError("transient", "Too many attempts. Wait a minute and try again.");
  if (status >= 500) return new ClientError("transient", "The sign-in service is unavailable. Try again shortly.");
  return new ClientError("unknown", "That request did not complete.");
}

async function authErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "code" in body) {
      const { code } = body as { code?: unknown };
      return typeof code === "string" ? code : undefined;
    }
  } catch {
    // A body that will not parse tells us nothing; fall back to the status.
  }
  return undefined;
}

export function createClient(config: ClientConfig) {
  const authBaseUrl = config.authBaseUrl?.trim().replace(/\/$/, "");
  const apiBaseUrl = config.apiBaseUrl?.trim().replace(/\/$/, "");
  const doFetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  let accessToken: string | undefined;

  // A public landing page can render without account services configured.
  // Refuse requests before sending credentials or creating a partial account.
  const requireAccountServices = () => {
    if (!authBaseUrl || !apiBaseUrl) {
      throw new ClientError("transient", "Account access is unavailable here. Please use siqshift.siqstack.com.");
    }
  };

  const authRequest = async (path: string, init: RequestInit = {}): Promise<Response> => {
    requireAccountServices();
    try {
      return await doFetch(`${authBaseUrl}${path}`, { ...init, credentials: "include" });
    } catch {
      throw new ClientError("transient", "Cannot reach the sign-in service.");
    }
  };

  /** Trades the Neon Auth session cookie for a JWT the API will accept. */
  const refreshAccessToken = async (): Promise<string> => {
    const response = await authRequest("/token");
    if (!response.ok) throw new ClientError("auth", "Sign in to continue.");
    const body: unknown = await response.json();
    const token = (body as { token?: unknown }).token;
    if (typeof token !== "string" || token.length === 0) {
      throw new ClientError("unknown", "The sign-in service returned no token.");
    }
    accessToken = token;
    return token;
  };

  const apiRequest = async (path: string, init: RequestInit = {}): Promise<Response> => {
    requireAccountServices();
    const token = accessToken ?? (await refreshAccessToken());
    const send = (bearer: string) => doFetch(`${apiBaseUrl}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${bearer}` },
    });

    let response: Response;
    try {
      response = await send(token);
    } catch {
      throw new ClientError("transient", "Cannot reach the server.");
    }

    // A 15-minute JWT expires during an open dashboard; refresh once and retry
    // rather than bouncing the user back to sign-in.
    if (response.status === 401) {
      const refreshed = await refreshAccessToken();
      try {
        response = await send(refreshed);
      } catch {
        throw new ClientError("transient", "Cannot reach the server.");
      }
    }
    if (!response.ok) throw classify(response.status, await apiErrorMessage(response));
    return response;
  };

  const json = async <T>(path: string): Promise<T> => (await apiRequest(path)).json() as Promise<T>;

  return {
    get hasSession(): boolean {
      return accessToken !== undefined;
    },

    /**
     * Trades a persisted Neon Auth cookie for a fresh JWT on page load, so a
     * returning user skips the sign-in form. False when there is no live cookie.
     */
    async restoreSession(): Promise<boolean> {
      try {
        await refreshAccessToken();
        return true;
      } catch {
        return false;
      }
    },

    async signIn(input: Credentials): Promise<void> {
      const response = await authRequest("/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) throw classifyAuth(response.status, await authErrorCode(response));
      await refreshAccessToken();
    },

    async signUp(input: SignUpInput): Promise<void> {
      const response = await authRequest("/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: input.email, password: input.password, name: input.name }),
      });
      if (!response.ok) throw classifyAuth(response.status, await authErrorCode(response));
      await refreshAccessToken();

      // Provision explicitly and first, so the invite code decides the workspace
      // before any other call creates a personal one.
      await apiRequest("/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(input.inviteCode === undefined ? {} : { inviteCode: input.inviteCode }),
          ...(input.workspaceName === undefined ? {} : { workspaceName: input.workspaceName }),
        }),
      });
    },

    /** Neon Auth answers 200 whether or not the email has an account, so the caller cannot learn which. */
    async requestPasswordReset(email: string, redirectTo: string): Promise<void> {
      const response = await authRequest("/request-password-reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, redirectTo }),
      });
      if (!response.ok) throw classifyAuth(response.status, await authErrorCode(response));
    },

    async resetPassword(input: { token: string; newPassword: string }): Promise<void> {
      const response = await authRequest("/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ newPassword: input.newPassword, token: input.token }),
      });
      if (!response.ok) throw classifyAuth(response.status, await authErrorCode(response));
    },

    async signOut(): Promise<void> {
      accessToken = undefined;
      // Neon Auth refuses any content type but JSON with a 415, and this call is
      // swallowed below, so omitting it signed the tab out while leaving the
      // session cookie alive: the next reload silently signed the person back in.
      await authRequest("/sign-out", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => undefined);
    },

    organization: () => json<OrganizationResponse>("/organization"),

    /** Moves this account into a teammate's workspace after the fact. */
    async joinOrganization(inviteCode: string): Promise<void> {
      await apiRequest("/organization/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inviteCode }),
      });
    },

    /** Renames the caller's workspace; the server refuses anyone who is not its administrator. */
    async renameOrganization(name: string): Promise<OrganizationResponse> {
      const response = await apiRequest("/organization", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      return response.json() as Promise<OrganizationResponse>;
    },

    /** Every shift in the range grouped by the codebase it worked - the group heads alone. */
    agentShifts: (query = "") => json<AgentShiftsResponse>(`/reports/agent-shifts${query}`),

    /** One group's shifts, a page at a time; the query names the group and the page. */
    agentShiftRows: (query = "") => json<AgentShiftRowsResponse>(`/reports/agent-shifts/rows${query}`),

    /**
     * Who is running an agent right now, grouped by person; the scope narrows the live view.
     * A server from before sessions said working or waiting sends no state, read here as none said.
     */
    async liveAgentSessions(query = ""): Promise<LiveAgentSessionsResponse> {
      const response = await json<LiveAgentSessionsResponse>(`/reports/agent-sessions/live${query}`);
      return {
        people: response.people.map((person) => ({
          ...person,
          sessions: person.sessions.map((session) => ({ ...session, state: session.state ?? null })),
        })),
      };
    },

    /** The caller's workspace for the team view, every total added up on the server. */
    workspace: (query = "") => json<WorkspaceReportResponse>(`/reports/workspace${query}`),
    report: (query = "") => json<ReportResponse>(`/reports${query}`),
    me: () => json<MeResponse>("/me"),

    /** Puts up the member's own picture; the server judges its type by the bytes and answers with the new version. */
    async uploadPicture(bytes: Uint8Array<ArrayBuffer>): Promise<MeResponse> {
      const response = await apiRequest("/me/picture", {
        method: "PUT",
        headers: { "content-type": "image/jpeg" },
        body: bytes,
      });
      return response.json() as Promise<MeResponse>;
    },

    async removePicture(): Promise<MeResponse> {
      const response = await apiRequest("/me/picture", { method: "DELETE" });
      return response.json() as Promise<MeResponse>;
    },

    /** A member's picture bytes. The version in the URL is what lets the browser keep them for good. */
    async memberPicture(userId: string, version: string): Promise<Uint8Array> {
      const response = await apiRequest(`/users/${userId}/picture?v=${encodeURIComponent(version)}`);
      return new Uint8Array(await response.arrayBuffer());
    },

    /** The caller's machines and the build each last uploaded from; a teammate's by id, which only an administrator may read. */
    devices: (userId?: string) =>
      json<DeviceListResponse>(userId === undefined ? "/devices" : `/devices?userId=${encodeURIComponent(userId)}`),

    /** One member's breakdown; `userId` in the query names a teammate. */
    meStats: (query = "") => json<MeStatsResponse>(`/me/stats${query}`),

    /**
     * Claims the first-administrator role in a workspace that predates roles
     * and so has no admin at all. The server refuses (409) once any admin
     * exists, which makes calling this on every boot a safe no-op.
     */
    async claimAdmin(): Promise<void> {
      await apiRequest("/organization/claim-admin", { method: "POST" });
    },

    /** The saved view state; the web dashboard reads and writes its range only. */
    preferences: () => json<ViewPreferences>("/me/preferences"),
    async updatePreferences(patch: ViewPreferencesUpdate): Promise<ViewPreferences> {
      const response = await apiRequest("/me/preferences", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      return response.json() as Promise<ViewPreferences>;
    },

    projects: () => json<ProjectListResponse>("/projects"),
    /** The viewer's own repositories no folder link claims yet, for the New project box. */
    repositoryChoices: () => json<RepositoryChoiceListResponse>("/projects/repositories"),
    /** With `repoKey`, the project is created with a folder link for that repository. */
    async createProject(name: string, repoKey?: string): Promise<ProjectListItem> {
      const response = await apiRequest("/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(repoKey === undefined ? { name } : { name, repoKey }),
      });
      return response.json() as Promise<ProjectListItem>;
    },
    async updateProject(id: string, patch: { name: string } | ProjectAppearance): Promise<ProjectListItem> {
      const response = await apiRequest(`/projects/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      return response.json() as Promise<ProjectListItem>;
    },
    projectUsage: (id: string) => json<ProjectUsageResponse>(`/projects/${id}/usage`),
    async deleteProject(id: string, body: ProjectDeleteRequest): Promise<void> {
      await apiRequest(`/projects/${id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  };
}

export type Client = ReturnType<typeof createClient>;
