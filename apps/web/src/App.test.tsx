import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type MeStatsResponse } from "@siqshift/shared";
import { localDay } from "@siqshift/shared/dashboard-view";
import { buildAppRows } from "@siqshift/shared/ui";
import { App, rangeQuery } from "./App.js";
import { ClientError, type Client } from "./client.js";
import { macInstallerUrl, windowsInstallerUrl } from "./DownloadInstaller.js";

// jsdom has no WebGL context; the shader is decorative.
vi.mock("@siqshift/shared/webgl-shader", () => ({ WebGLShader: () => null }));

const organization = { id: "00000000-0000-4000-8000-000000000001", name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" };

/// The App's own Today-card tick, which these tests drive by hand.
const TODAY_REFRESH_MS = 60_000;

/// Two projects, so the filing header has something to change to.
const pickableProjects = [
  { id: "p1", name: "General", createdAt: "2026-08-10T12:00:00.000Z", isArchived: false, isDefault: true },
  { id: "p2", name: "Client", createdAt: "2026-08-11T12:00:00.000Z", isArchived: false, isDefault: false },
];

const teamMembers = [
  { rank: 1, user: { id: "u1", name: "Sam" }, activeSeconds: 8_040, agentSeconds: 10_800, project: { id: "p1", name: "General" } },
  { rank: 2, user: { id: "u2", name: "Alex" }, activeSeconds: 3_600, agentSeconds: 0, project: { id: "p2", name: "Client" } },
];

/// The team view's one read, as `/reports/workspace` serves it: every total
/// already added up on the server.
const workspaceReport = {
  filters: {},
  activeSeconds: 11_640,
  agentSeconds: 10_800,
  hourly: [
    { hourStart: "2026-08-06T13:00:00.000Z", activeSeconds: 3_000, agentSeconds: 3_600 },
    { hourStart: "2026-08-06T14:00:00.000Z", activeSeconds: 1_800, agentSeconds: 0 },
  ],
  projects: [
    { project: { id: "p1", name: "General", icon: "grid", color: "#a3b3c2" }, durationSeconds: 8_040 },
    { project: { id: "p2", name: "Client", icon: "rocket", color: "#ff9d8a" }, durationSeconds: 3_600 },
  ],
  agents: [{ source: "claude_code", durationSeconds: 10_800 }],
  members: teamMembers,
};

/// Alex alone: the whole team is the viewer.
const workspaceOfOne = {
  ...workspaceReport,
  activeSeconds: 3_600,
  agentSeconds: 0,
  hourly: [{ hourStart: "2026-08-06T13:00:00.000Z", activeSeconds: 3_600, agentSeconds: 0 }],
  projects: [{ project: { id: "p2", name: "Client" }, durationSeconds: 3_600 }],
  agents: [],
  members: [{ ...teamMembers[1]!, rank: 1 }],
};

/// A workspace whose roster recorded nothing in the range: the server still
/// lists every member, at zero.
const quietWorkspace = {
  ...workspaceReport,
  activeSeconds: 0,
  agentSeconds: 0,
  hourly: [],
  projects: [],
  agents: [],
  members: [{ rank: 1, user: { id: "u2", name: "Alex" }, activeSeconds: 0, agentSeconds: 0, project: null }],
};

/// The signed-in viewer is Alex, so the board highlights u2 by default.
const self = { id: "u2", email: "alex@example.com", name: "Alex" };

const memberStats = {
  filters: {},
  totalDurationSeconds: 7_200,
  attributedSeconds: 5_400,
  unattributedSeconds: 1_800,
  activeSeconds: 7_200,
  agentSeconds: 3_600,
  concurrency: { t0Seconds: 3_600, t1Seconds: 3_600, t2Seconds: 0, t3PlusSeconds: 0, awaySeconds: 0 },
  byAgent: [
    { source: "claude_code", model: "claude-fable-5", durationSeconds: 3_000, sessionCount: 4, maxConcurrent: 2, medianSeconds: 750 },
    { source: "claude_code", model: null, durationSeconds: 600, sessionCount: 1, maxConcurrent: 1, medianSeconds: 600 },
  ],
  hourly: [],
  projects: [
    { project: { id: "p1", name: "General" }, durationSeconds: 7_200, attributedSeconds: 5_400, unattributedSeconds: 1_800, sessionCount: 3 },
  ],
  apps: [
    { processName: "claude.exe", durationSeconds: 3_600 },
    { processName: "Code.exe", durationSeconds: 1_800 },
  ],
  sites: [],
  agents: [],
};

const rosterAgent = {
  id: "00000000-0000-4000-8000-0000000000a1",
  name: "Claude Code @ General",
  source: "claude_code",
  status: "anonymous" as const,
  owner: { id: "u2", name: "Alex" },
  project: { id: "p1", name: "General" },
  repoName: "siqshift",
  repoRoot: "C:/dev/siqshift",
  createdAt: "2026-08-01T00:00:00.000Z",
};

/// The shifts behind each group, keyed the way the API serves them: a drawer
/// asks for one group's page, and the heads carry none of this.
const agentShiftRowsByGroup: Record<string, readonly Record<string, unknown>[]> = {
  siqshift: [
    {
      id: "00000000-0000-4000-8000-000000000601",
      source: "claude_code",
      owner: { id: "u2", name: "Alex" },
      model: "claude-opus-5",
      startedAt: "2026-08-06T15:00:00.000Z",
      endedAt: "2026-08-06T16:00:00.000Z",
      agentSeconds: 3_600,
      commitCount: 2,
    },
    {
      id: "00000000-0000-4000-8000-000000000602",
      source: "claude_code",
      owner: { id: "u2", name: "Alex" },
      model: null,
      startedAt: "2026-08-06T13:00:00.000Z",
      endedAt: "2026-08-06T13:30:00.000Z",
      agentSeconds: 1_800,
      commitCount: 0,
    },
  ],
  "null:unidentified-run-directory": [{
    id: "00000000-0000-4000-8000-000000000603",
    source: "pi",
    owner: { id: "u2", name: "Alex" },
    model: "deepseek-v4-pro",
    startedAt: "2026-08-06T12:00:00.000Z",
    endedAt: "2026-08-06T12:30:00.000Z",
    agentSeconds: 1_800,
    commitCount: 1,
  }],
};

/// The hour buckets the server folds over those shifts, contiguous from the
/// first one onward so the quiet 14:00 reads as quiet rather than vanishing.
const agentShiftsHourly = [12, 13, 14, 15].map((hour) => ({
  hourStart: `2026-08-06T${String(hour).padStart(2, "0")}:00:00.000Z`,
  activeSeconds: 0,
  agentSeconds: hour === 15 ? 3_600 : hour === 14 ? 0 : 1_800,
  inputTokens: null,
  outputTokens: null,
  cacheCreationInputTokens: null,
  cacheReadInputTokens: null,
}));

/// The agents' read: two codebases, three shifts, one decided commit. Heads
/// only - the shifts hang behind `groupKey`.
const agentShiftsResponse = {
  filters: {},
  totalAgentSeconds: 7_200,
  /// Heaviest first, summing back to the total the way the server builds it.
  people: [
    { owner: { id: "u2", name: "Alex" }, agentSeconds: 5_400, shiftCount: 2 },
    { owner: { id: "u3", name: "Sam" }, agentSeconds: 1_800, shiftCount: 1 },
  ],
  hourly: agentShiftsHourly,
  groups: [
    {
      groupKey: "siqshift",
      repo: "siqshift",
      agentSeconds: 5_400,
      shiftCount: 2,
      heldRate: 0.5,
    },
    {
      groupKey: "null:unidentified-run-directory",
      repo: null,
      nullCause: "unidentified-run-directory",
      agentSeconds: 1_800,
      shiftCount: 1,
      heldRate: null,
    },
  ],
  runtimes: [
    { source: "claude_code", agentSeconds: 5_400, shiftCount: 2 },
    { source: "pi", agentSeconds: 1_800, shiftCount: 1 },
  ],
};

/// What the server sends for Sam alone: his own tokens, runtimes and repos.
const samAgentShifts = {
  ...agentShiftsResponse,
  filters: { userId: "u1" },
  totalAgentSeconds: 1_800,
  tokenTotals: { tokensIn: 40_000, tokensOut: 2_000, tokens: 42_000 },
  groups: [agentShiftsResponse.groups[1]!],
  runtimes: [{ source: "pi", agentSeconds: 1_800, shiftCount: 1, tokens: 42_000 }],
};

/// Sam's own read, with every figure told apart from the viewer's and the team's.
const samStats = {
  ...memberStats,
  totalDurationSeconds: 9_000,
  activeSeconds: 5_400,
  agentSeconds: 7_200,
  concurrency: { t0Seconds: 1_800, t1Seconds: 1_800, t2Seconds: 1_800, t3PlusSeconds: 0, awaySeconds: 0 },
  projects: [
    { project: { id: "p2", name: "Client" }, durationSeconds: 9_000, attributedSeconds: 9_000, unattributedSeconds: 0, sessionCount: 2 },
  ],
  apps: [{ processName: "Code.exe", durationSeconds: 5_400 }],
};

const queryOf = (call: readonly unknown[] | undefined): URLSearchParams =>
  new URLSearchParams(((call?.[0] ?? "") as string).replace(/^\?/, ""));

/// Answers the way the server does: for the person the query names, or for the viewer.
const meStatsPerPerson = (query = "") => Promise.resolve(queryOf([query]).get("userId") === "u1" ? samStats : memberStats);
const agentShiftsPerPerson = (query = "") =>
  Promise.resolve(queryOf([query]).get("userId") === "u1" ? samAgentShifts : agentShiftsResponse);

/// One group's page, cut from the cursor the way the endpoint cuts it: the
/// first row strictly after the named one in the group's own ordering.
const agentShiftRowsFor = (query = "", pageSize = 50) => {
  const params = new URLSearchParams(query.replace(/^\?/, ""));
  const all = agentShiftRowsByGroup[params.get("groupKey") ?? ""] ?? [];
  const afterId = params.get("afterId");
  const start = afterId === null ? 0 : all.findIndex((row) => row.id === afterId) + 1;
  const shifts = all.slice(start, start + pageSize);
  const last = shifts.at(-1);
  return {
    filters: {},
    shifts,
    nextCursor: last === undefined || start + shifts.length >= all.length
      ? null
      : { startedAt: last.startedAt, id: last.id },
  };
};

function clientFor(overrides: Partial<Client> = {}): Client {
  return {
    hasSession: false,
    signIn: vi.fn().mockResolvedValue(undefined),
    signUp: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
    organization: vi.fn().mockResolvedValue({ organization }),
    claimAdmin: vi.fn().mockRejectedValue(new ClientError("validation", "A workspace administrator already exists.")),
    workspace: vi.fn().mockResolvedValue(workspaceReport),
    me: vi.fn().mockResolvedValue({ user: self }),
    meStats: vi.fn().mockResolvedValue(memberStats),
    projects: vi.fn().mockResolvedValue({ projects: [{ id: "p1", name: "General", createdAt: "2026-08-10T12:00:00.000Z", isArchived: false, isDefault: true }], selectedProjectId: null }),
    repositoryChoices: vi.fn().mockResolvedValue({ repositories: [] }),
    preferences: vi.fn().mockResolvedValue({ scope: "all", range: "30d" }),
    updatePreferences: vi.fn().mockResolvedValue({ scope: "all", range: "30d" }),
    report: vi.fn().mockResolvedValue({ rows: [], totalDurationSeconds: 0, filters: {}, pagination: { page: 1, pageSize: 25, totalRows: 0, totalPages: 0 } }),
    joinOrganization: vi.fn().mockResolvedValue(undefined),
    restoreSession: vi.fn().mockResolvedValue(false),
    agentShifts: vi.fn().mockResolvedValue(agentShiftsResponse),
    agentShiftRows: vi.fn().mockImplementation((query: string = "") => Promise.resolve(agentShiftRowsFor(query))),
    liveAgentSessions: vi.fn().mockResolvedValue({ people: [] }),
    devices: vi.fn().mockResolvedValue({ devices: [] }),
    uploadPicture: vi.fn().mockResolvedValue({ user: self }),
    removePicture: vi.fn().mockResolvedValue({ user: self }),
    // No fixture names a picture, so nothing asks for one unless a test does.
    memberPicture: vi.fn().mockRejectedValue(new ClientError("validation", "Picture not found.")),
    ...overrides,
  } as unknown as Client;
}

type Person = ReturnType<typeof userEvent.setup>;

/// Fills the sign-in dialog on the page already rendered.
async function signInAgain(person: Person) {
  await person.click(await screen.findByRole("button", { name: "Sign in" }));
  // The dialog keeps the email from an earlier attempt, so clear it first.
  const email = await screen.findByLabelText("Email");
  await person.clear(email);
  await person.type(email, "alex@example.com");
  await person.type(screen.getByLabelText("Password"), "long-enough-password");
  await person.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign in" }));
}

async function signIn(client: Client, person: Person = userEvent.setup()) {
  render(<App client={client} />);
  await signInAgain(person);
  return person;
}

/// The board, the breakdowns and the history live behind the foot button, the
/// way the desktop app files everything historical behind "All stats".
async function openAllStats(person: Person) {
  await person.click(await screen.findByRole("button", { name: "All stats" }));
  return within(await screen.findByRole("dialog", { name: "All stats" }));
}

/// One figure on the page's one totals row: the team's, or the named person's.
const totalFigure = (view: ReturnType<typeof within>, label: string, personName?: string) =>
  within(view.getByLabelText(personName === undefined ? "Totals" : `Totals for ${personName}`))
    .getByText(label).nextElementSibling?.querySelector("b");

/// A board row is the page's picker: this points every card at one person.
const pickPerson = (person: Person, view: ReturnType<typeof within>, name: string) =>
  person.click(view.getByRole("button", { name: `Show ${name}'s work` }));

/// Projects, the team's invite code and signing out live in the settings
/// panel, the way the desktop app files them.
async function openSettings(person: Person) {
  await person.click(await screen.findByRole("button", { name: "Settings" }));
  return within(await screen.findByRole("dialog", { name: "Settings" }));
}

/// A running session as the live read sends it, started `ago` seconds before now.
const runningSession = (fields: {
  id: number;
  source: string;
  repo: string | null;
  model: string | null;
  ago: number;
  state: "working" | "waiting" | null;
  project?: { id: string; name: string };
}) => ({
  id: `00000000-0000-4000-8000-0000000007${String(fields.id).padStart(2, "0")}`,
  source: fields.source,
  repo: fields.repo,
  project: fields.project ?? null,
  model: fields.model,
  startedAt: new Date(Date.now() - fields.ago * 1_000).toISOString(),
  state: fields.state,
  description: "A sentence the card no longer draws",
});

/// What each tile on the Live now card states: its codebase, model, running time and state.
const tilesOf = (live: HTMLElement) =>
  [...live.querySelectorAll(".live-tile")].map((tile) => [
    tile.querySelector(".live-tile-codebase")?.textContent ?? null,
    tile.querySelector(".live-tile-model")?.textContent ?? null,
    tile.querySelector(".live-tile-running")?.textContent ?? null,
    tile.querySelector(".live-tile-state")?.textContent ?? null,
  ]);

describe("app row folding", () => {
  it("never folds an agent runtime into Everything else", () => {
    // Nine heavy apps outrank a lightly-used Claude Code; the fold must not
    // swallow the agent row that anchors its by-agent note.
    const apps = [
      ...Array.from({ length: 9 }, (_, index) => ({ processName: `app-${index}.exe`, durationSeconds: 9_000 - index })),
      { processName: "claude.exe", durationSeconds: 60 },
    ];

    const rows = buildAppRows(apps);

    expect(rows.map((row) => row.key)).toContain("agent-clis");
    const fold = rows.find((row) => row.key === "everything-else");
    // The fold keeps only the non-agent tail.
    expect(fold?.durationSeconds).toBe(9_000 - 8);
    expect(rows.filter((row) => row.agent)).toHaveLength(1);
  });
});

describe("dashboard", () => {
  it("lays the team out as the home page's example workspace", async () => {
    // Arrange
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ workspace }));
    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();

    // Act
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Assert
    expect(stats.getByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    expect(stats.getByText(/^Last 30 days · /)).toBeInTheDocument();
    expect(totalFigure(stats, "Active time")).toHaveTextContent("3h 14m");
    expect(totalFigure(stats, "Agent time")).toHaveTextContent("3h 00m");
    const graph = within(stats.getByRole("region", { name: "Over time" })).getByTestId("work-chart");
    expect(graph.querySelector('[data-series="agent"]')).not.toBeNull();
    expect(graph.querySelector('[data-series="active"]')).not.toBeNull();
    const [, first, second] = within(stats.getByRole("table", { name: "People" })).getAllByRole("row");
    expect(first).toHaveTextContent(/^1SSam2h 14m3h 00m$/);
    expect(second).toHaveTextContent(/^2AAlexYou1h 00m0s$/);
    // Every list at once, with no switch between them, and no list of projects.
    expect(stats.queryByRole("region", { name: "Projects" })).toBeNull();
    const agents = within(stats.getByRole("region", { name: "Agents" }));
    expect(agents.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Claude Code2 shifts-1h 30m", "Pi1 shift-30m"]);
    expect(agents.getByText("Agent time")).toBeInTheDocument();
    expect(stats.getByRole("region", { name: "Repos" })).toBeInTheDocument();
    expect(stats.getByRole("region", { name: /Live now/ })).toBeInTheDocument();
    expect(stats.queryByRole("group", { name: "Projects or agents" })).toBeNull();
    expect(stats.queryByText("Local agents, shared visibility")).toBeNull();
    expect(workspace.mock.calls.at(-1)?.[0]).toContain("fromAt=");
  });

  it("has no Humans or Agents switch: one page holds everything", async () => {
    // Arrange
    const person = await signIn(clientFor());

    // Act
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Assert
    expect(stats.queryByRole("group", { name: "Humans or agents" })).toBeNull();
    expect(stats.queryByRole("button", { name: "Humans" })).toBeNull();
    expect(stats.queryByRole("button", { name: "Agents" })).toBeNull();
    expect(stats.queryByRole("tab")).toBeNull();
  });

  it("draws each kept metric once in one totals row, with no Recorded time and no count tiles", async () => {
    // Arrange: told apart, so a figure drawn from the wrong source shows.
    const person = await signIn(clientFor({
      agentShifts: vi.fn().mockResolvedValue({ ...agentShiftsResponse, tokenTotals: { tokensIn: 900_000, tokensOut: 300_000, tokens: 1_200_000 } }),
    }));

    // Act
    const stats = await openAllStats(person);
    const totals = within(await stats.findByLabelText("Totals"));
    await waitFor(() => expect(totalFigure(stats, "Tokens")).toHaveTextContent("1.2M"));

    // Assert
    expect(stats.getAllByLabelText(/^Totals/)).toHaveLength(1);
    expect(totals.getAllByRole("term").map((term) => term.textContent)).toEqual(["Tokens", "Active time", "Agent time"]);
    expect(totalFigure(stats, "Active time")).toHaveTextContent("3h 14m");
    expect(totalFigure(stats, "Agent time")).toHaveTextContent("3h 00m");
    expect(totals.queryByText("Recorded time")).toBeNull();
    expect(totals.queryByText("whole sessions")).toBeNull();
    for (const retired of ["People", "Projects", "Shifts", "Repos"]) {
      expect(totals.queryByText(retired)).toBeNull();
    }
  });

  it("says in one plain note what each time total counts", async () => {
    // Arrange
    const person = await signIn(clientFor());

    // Act
    const stats = await openAllStats(person);
    const totals = within(await stats.findByLabelText("Totals"));

    // Assert
    expect(totals.getByText("Active time").nextElementSibling).toHaveTextContent("minutes at the computer");
    expect(totals.getByText("Agent time").nextElementSibling)
      .toHaveTextContent("every agent added up, so ten agents for an hour count ten hours");
  });

  it("names no project beside a person on the board or in a person's page", async () => {
    // Arrange
    const person = await signIn(clientFor());

    // Act
    const stats = await openAllStats(person);
    const board = within(await stats.findByRole("table", { name: "People" }));

    // Assert: each row is a person and their figures, with no project line under the name.
    for (const row of board.getAllByRole("row").slice(1)) {
      expect(row.querySelector(".project-icon")).toBeNull();
      expect(row.querySelector(".tv-sub")).toBeNull();
      expect(row).not.toHaveTextContent(/General|Client/);
    }

    // Act
    await pickPerson(person, stats, "Alex");
    await stats.findByLabelText("Totals for Alex");

    // Assert
    expect(board.getByRole("button", { name: "Show Alex's work" })).not.toHaveTextContent(/General|Client/);
  });

  it("wears each project's own icon and color in the project filter", async () => {
    // Arrange
    const person = await signIn(clientFor({ projects: vi.fn().mockResolvedValue({ projects: pickableProjects, selectedProjectId: null }) }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await person.click(stats.getByRole("button", { name: /^Project: / }));
    const choices = within(stats.getByRole("radiogroup", { name: "Project" })).getAllByRole("radio");

    // Assert: the pair the server sent, General's own among them.
    expect(choices.slice(1).map((choice) => [choice.querySelector(".project-icon")?.getAttribute("data-icon"), choice.querySelector(".project-icon rect")?.getAttribute("fill")]))
      .toEqual([["grid", "#a3b3c2"], ["rocket", "#ff9d8a"]]);
  });

  it("wears the project list's own pair in the filter for a project the report has not listed yet", async () => {
    // Arrange: the workspace report lists only Client, so only the viewer's
    // project list, which says General is the default, can draw General.
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: pickableProjects, selectedProjectId: null }),
      workspace: vi.fn().mockResolvedValue({ ...workspaceReport, projects: [workspaceReport.projects[1]!] }),
    }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await person.click(stats.getByRole("button", { name: /^Project: / }));
    const choice = within(stats.getByRole("radiogroup", { name: "Project" })).getByRole("radio", { name: "General" });

    // Assert
    const tile = choice.querySelector(".project-icon");
    expect(tile).toHaveAttribute("data-icon", "grid");
    expect(tile?.querySelector("rect")).toHaveAttribute("fill", "#a3b3c2");
  });

  it("orders the board only by what its rows show, active or agent time", async () => {
    // Arrange
    const person = await signIn(clientFor());

    // Act
    const stats = await openAllStats(person);
    const sort = await stats.findByRole("combobox", { name: /Rank by/ });

    // Assert: each choice is a column on the row; leverage is not one.
    expect(within(sort).getAllByRole("option").map((option) => option.textContent)).toEqual(["By active time", "By agent time"]);
  });

  it("re-ranks the board by agent time when it is asked to, never changing who is picked", async () => {
    // Arrange: Alex has the most agent time but the least active time.
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue({
        ...workspaceReport,
        members: [
          { ...teamMembers[0]!, agentSeconds: 600 },
          { ...teamMembers[1]!, agentSeconds: 7_200 },
        ],
      }),
    }));
    const stats = await openAllStats(person);
    const rows = () => within(stats.getByRole("table", { name: "People" })).getAllByRole("row").slice(1).map((row) => row.textContent);
    await stats.findByLabelText("Totals");
    expect(rows()).toEqual(["1SSam2h 14m10m", "2AAlexYou1h 00m2h 00m"]);
    await pickPerson(person, stats, "Sam");

    // Act
    await person.selectOptions(stats.getByRole("combobox", { name: /Rank by/ }), "By agent time");

    // Assert
    expect(rows()).toEqual(["1AAlexYou1h 00m2h 00m", "2SSam2h 14m10m"]);
    expect(stats.getByRole("button", { name: "Show Sam's work" })).toHaveAttribute("aria-pressed", "true");
    expect(stats.getByLabelText("Totals for Sam")).toBeInTheDocument();
  });

  it("keeps the board's chosen ranking after All stats is closed and opened again", async () => {
    // Arrange
    const person = await signIn(clientFor());
    const stats = await openAllStats(person);
    await person.selectOptions(await stats.findByRole("combobox", { name: /Rank by/ }), "By agent time");

    // Act
    await person.click(screen.getByRole("button", { name: "Close all stats" }));
    const reopened = await openAllStats(person);

    // Assert
    expect(await reopened.findByRole("combobox", { name: /Rank by/ })).toHaveDisplayValue("By agent time");
  });

  it("shows each person's tokens in and out, a dash for someone who reported none, and ranks by them", async () => {
    // Arrange: Alex's agents reported tokens; Sam's ran but reported none.
    const person = await signIn(clientFor({
      agentShifts: vi.fn().mockResolvedValue({
        ...agentShiftsResponse,
        tokenTotals: { tokensIn: 1_100_000, tokensOut: 100_000, tokens: 1_200_000 },
        people: [
          { owner: { id: "u2", name: "Alex" }, agentSeconds: 5_400, shiftCount: 2, tokens: { tokensIn: 1_100_000, tokensOut: 100_000, tokens: 1_200_000 } },
          { owner: { id: "u1", name: "Sam" }, agentSeconds: 1_800, shiftCount: 1, tokens: null },
        ],
      }),
    }));
    const stats = await openAllStats(person);
    const board = within(await stats.findByRole("table", { name: "People" }));
    await board.findByRole("columnheader", { name: "Tokens" });
    const rows = () => board.getAllByRole("row").slice(1).map((row) => row.textContent);
    expect(rows()).toEqual(["1SSam2h 14m3h 00m-", "2AAlexYou1h 00m0s1.1M in 100k out"]);
    // Assert: the cell's bold value is two lines, in then out, with no total line.
    const tokensCell = board.getByText("1.1M in").closest("td")!;
    expect([...tokensCell.querySelectorAll(".tv-cell-line")].map((line) => line.textContent)).toEqual(["1.1M in", "100k out"]);
    expect(tokensCell).not.toHaveTextContent("1.2M");
    expect(tokensCell).toHaveAttribute("title", "1,200,000 tokens: 1,100,000 in, 100,000 out");

    // Act
    await person.selectOptions(stats.getByRole("combobox", { name: /Rank by/ }), "By tokens");

    // Assert: the reporter ranks above the person with no report.
    expect(rows()).toEqual(["1AAlexYou1h 00m0s1.1M in 100k out", "2SSam2h 14m3h 00m-"]);
  });

  it("ranks the board by each person's total tokens and sizes the bar by it, not by the in or out line", async () => {
    // Arrange: Alex's total is the larger though Sam took in more.
    const person = await signIn(clientFor({
      agentShifts: vi.fn().mockResolvedValue({
        ...agentShiftsResponse,
        tokenTotals: { tokensIn: 700_000, tokensOut: 1_000_000, tokens: 1_700_000 },
        people: [
          { owner: { id: "u2", name: "Alex" }, agentSeconds: 5_400, shiftCount: 2, tokens: { tokensIn: 100_000, tokensOut: 900_000, tokens: 1_000_000 } },
          { owner: { id: "u1", name: "Sam" }, agentSeconds: 1_800, shiftCount: 1, tokens: { tokensIn: 600_000, tokensOut: 100_000, tokens: 700_000 } },
        ],
      }),
    }));
    const stats = await openAllStats(person);
    const board = within(await stats.findByRole("table", { name: "People" }));
    await board.findByRole("columnheader", { name: "Tokens" });

    // Act
    await person.selectOptions(stats.getByRole("combobox", { name: /Rank by/ }), "By tokens");

    // Assert
    const [alex, sam] = board.getAllByRole("row").slice(1);
    expect(alex).toHaveTextContent(/^1AAlexYou/);
    expect(alex).toHaveTextContent("100k in 900k out");
    expect(sam).toHaveTextContent(/^2SSam/);
    expect(sam).toHaveTextContent("600k in 100k out");
    const share = (row: HTMLElement) => row.querySelector<HTMLElement>("td.is-tokens .tv-cell-bar")?.style.getPropertyValue("--share");
    expect([share(alex!), share(sam!)]).toEqual(["100%", "70%"]);
  });

  it("keeps the board's tokens and ranking while a picked person's read loads, and drops them for a new range", async () => {
    // Arrange: the team's read carries everyone's tokens; every later read stays pending.
    const agentShifts = vi.fn()
      .mockResolvedValueOnce({
        ...agentShiftsResponse,
        tokenTotals: { tokensIn: 1_100_000, tokensOut: 100_000, tokens: 1_200_000 },
        people: [
          { owner: { id: "u2", name: "Alex" }, agentSeconds: 5_400, shiftCount: 2, tokens: { tokensIn: 1_100_000, tokensOut: 100_000, tokens: 1_200_000 } },
          { owner: { id: "u1", name: "Sam" }, agentSeconds: 1_800, shiftCount: 1, tokens: null },
        ],
      })
      .mockReturnValue(new Promise(() => {}));
    const person = await signIn(clientFor({ agentShifts }));
    const stats = await openAllStats(person);
    const table = () => within(stats.getByRole("table", { name: "People" }));
    const rows = () => table().getAllByRole("row").slice(1).map((row) => row.textContent);
    await within(await stats.findByRole("table", { name: "People" })).findByRole("columnheader", { name: "Tokens" });
    await person.selectOptions(stats.getByRole("combobox", { name: /Rank by/ }), "By tokens");
    const tokensOrder = ["1AAlexYou1h 00m0s1.1M in 100k out", "2SSam2h 14m3h 00m-"];
    expect(rows()).toEqual(tokensOrder);

    // Act
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");

    // Assert: Sam's read is still out, and the board has not moved.
    expect(agentShifts).toHaveBeenLastCalledWith(expect.stringContaining("userId=u1"));
    expect(table().getByRole("columnheader", { name: "Tokens" })).toBeInTheDocument();
    expect(stats.getByRole("combobox", { name: /Rank by/ })).toHaveDisplayValue("By tokens");
    expect(rows()).toEqual(tokensOrder);

    // Act: a new range asks a new question of everyone's tokens.
    await person.click(stats.getByRole("button", { name: "7d" }));
    await stats.findByText(/^Last 7 days · /);
    const board = within(await stats.findByRole("table", { name: "People" }));

    // Assert
    expect(board.queryByRole("columnheader", { name: "Tokens" })).not.toBeInTheDocument();
    expect(within(stats.getByRole("combobox", { name: /Rank by/ })).queryByRole("option", { name: "By tokens" })).not.toBeInTheDocument();
  });

  it("leaves the board without a Tokens column or ranking while the agents read carries no tokens", async () => {
    // Arrange: an API that reads no token usage sends no token totals and no person's tokens.
    const person = await signIn(clientFor());

    // Act
    const stats = await openAllStats(person);
    const board = within(await stats.findByRole("table", { name: "People" }));
    await stats.findByRole("region", { name: "Agents" });

    // Assert
    expect(board.queryByRole("columnheader", { name: "Tokens" })).not.toBeInTheDocument();
    expect(within(stats.getByRole("combobox", { name: /Rank by/ })).queryByRole("option", { name: "By tokens" })).not.toBeInTheDocument();
  });

  it("draws the team totals the server added up, never a sum of the rows", async () => {
    // Arrange
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue({ ...workspaceReport, activeSeconds: 12_000, agentSeconds: 20_000 }),
    }));

    // Act
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Assert
    expect(totalFigure(stats, "Active time")).toHaveTextContent("3h 20m");
    expect(totalFigure(stats, "Agent time")).toHaveTextContent("5h 33m");
  });

  it("shows a workspace of one as that person: no board, their split and their apps", async () => {
    // Arrange
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const person = await signIn(clientFor({ workspace: vi.fn().mockResolvedValue(workspaceOfOne), meStats }));

    // Act
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals for Alex");
    await stats.findByRole("region", { name: "Apps" });

    // Assert: nobody else to pick, so no board, no way back and no hint to pick.
    expect(stats.queryByRole("table", { name: "People" })).toBeNull();
    expect(stats.queryByRole("button", { name: /^Show / })).toBeNull();
    expect(stats.queryByRole("button", { name: "Everyone" })).toBeNull();
    expect(stats.queryByText("Select a teammate to explore their work.")).toBeNull();
    // The person's own read: asked for by their id, and drawn on every card.
    expect(queryOf(meStats.mock.calls.find((call) => queryOf(call).has("userId"))).get("userId")).toBe("u2");
    expect(totalFigure(stats, "Active time", "Alex")).toHaveTextContent("2h 00m");
    expect(totalFigure(stats, "Agent time", "Alex")).toHaveTextContent("1h 00m");
    expect(stats.queryByRole("region", { name: "Active time, by agents running" })).not.toBeInTheDocument();
    const apps = within(stats.getByRole("region", { name: "Apps" }));
    expect(apps.getByText("Claude Code")).toBeInTheDocument();
    expect(apps.getByText("VS Code")).toBeInTheDocument();
  });

describe("a person's machines", () => {
  const machine = (id: number, appVersion: string | null, lastSeenAt: string) => ({
    id: `00000000-0000-4000-8000-0000000008${String(id).padStart(2, "0")}`,
    appVersion,
    lastSeenAt,
  });
  const samMachines = {
    devices: [
      machine(1, "0.2.7", "2026-08-06T15:00:00.000Z"),
      machine(2, "0.2.5", "2026-08-01T09:30:00.000Z"),
      machine(3, null, "2026-07-02T09:30:00.000Z"),
    ],
  };
  const adminSelf = { ...self, role: "admin" as const };

  it("shows an admin each build a picked teammate's machines last ran, an old one included", async () => {
    // Arrange
    const devices = vi.fn().mockResolvedValue(samMachines);
    const person = await signIn(clientFor({ devices, me: vi.fn().mockResolvedValue({ user: adminSelf }) }));
    const stats = await openAllStats(person);
    await stats.findByRole("table", { name: "People" });
    expect(stats.queryByRole("region", { name: "Machines" })).toBeNull();

    // Act
    await pickPerson(person, stats, "Sam");
    const machines = within(await stats.findByRole("region", { name: "Machines" }));

    // Assert
    const rows = await machines.findAllByRole("listitem");
    expect(rows.map((row) => row.firstElementChild?.firstElementChild?.textContent)).toEqual([
      "SIQshift 0.2.7",
      "SIQshift 0.2.5",
      "A build too old to say its version",
    ]);
    expect(rows[0]).toHaveTextContent(/Last seen Aug \d+, /);
    expect(devices).toHaveBeenCalledWith("u1");
  });

  it("asks a member for nothing about a teammate's machines and draws no card", async () => {
    // Arrange
    const devices = vi.fn().mockResolvedValue(samMachines);
    const person = await signIn(clientFor({ devices }));
    const stats = await openAllStats(person);
    await stats.findByRole("table", { name: "People" });

    // Act
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");

    // Assert
    expect(stats.queryByRole("region", { name: "Machines" })).toBeNull();
    expect(devices).not.toHaveBeenCalled();
  });

  it("lets a member see their own machines, and says so when none has uploaded", async () => {
    // Arrange
    const devices = vi.fn().mockResolvedValue({ devices: [] });
    const person = await signIn(clientFor({ devices }));
    const stats = await openAllStats(person);
    await stats.findByRole("table", { name: "People" });

    // Act
    await pickPerson(person, stats, "Alex");
    const machines = within(await stats.findByRole("region", { name: "Machines" }));

    // Assert
    expect(await machines.findByText("No desktop app has uploaded from this person yet.")).toBeInTheDocument();
    expect(devices).toHaveBeenCalledWith(undefined);
  });

  it.each([
    ["the server is unavailable", new ClientError("transient", "The server is unavailable. Try again shortly.")],
    ["the server refuses a role that changed since sign-in", new ClientError("auth", "Only a workspace administrator can read a teammate's devices.")],
  ])("says the machines could not be loaded, and keeps the session, when %s", async (_case, failure) => {
    // Arrange
    const devices = vi.fn().mockRejectedValue(failure);
    const person = await signIn(clientFor({ devices, me: vi.fn().mockResolvedValue({ user: adminSelf }) }));
    const stats = await openAllStats(person);
    await stats.findByRole("table", { name: "People" });

    // Act
    await pickPerson(person, stats, "Sam");
    const machines = within(await stats.findByRole("region", { name: "Machines" }));

    // Assert
    expect(await machines.findByText("Could not load this person's machines.")).toBeInTheDocument();
    expect(machines.queryByText("No desktop app has uploaded from this person yet.")).toBeNull();
    expect(stats.getByRole("table", { name: "People" })).toBeInTheDocument();
  });
});

  it("shows the invite code and copies it on request", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);
    expect(await settings.findByText("ACDEF-GHJKM")).toBeInTheDocument();

    // userEvent.setup() installs a getter-only clipboard stub, so spy on it
    // rather than replacing the property.
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await person.click(settings.getByRole("button", { name: "Copy code" }));

    expect(writeText).toHaveBeenCalledWith("ACDEF-GHJKM");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("renames the workspace from the Team section, and the new name shows at once", async () => {
    // Arrange
    const renameOrganization = vi.fn().mockResolvedValue({ organization: { ...organization, name: "Field Crew" } });
    const person = await signIn(clientFor({ renameOrganization }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    // Act
    await person.click(settings.getByRole("button", { name: "Rename the workspace" }));
    const input = settings.getByRole("textbox", { name: "New name for the workspace" });
    await person.clear(input);
    await person.type(input, "  Field Crew  ");
    await person.click(settings.getByRole("button", { name: "Save" }));

    // Assert: trimmed before it is sent; the page heading follows without a reload.
    expect(renameOrganization).toHaveBeenCalledWith("Field Crew");
    expect(await screen.findByRole("heading", { name: "Field Crew" })).toBeInTheDocument();
    expect(settings.getByText("Field Crew")).toBeInTheDocument();
    expect(settings.queryByRole("textbox", { name: "New name for the workspace" })).not.toBeInTheDocument();
  });

  it("shows a member why the server refused a rename, and keeps them signed in with the old name", async () => {
    // Arrange: a 403 reaches the page as an auth error carrying the server's sentence.
    const refusal = "Only a workspace administrator can rename the workspace.";
    const renameOrganization = vi.fn().mockRejectedValue(new ClientError("auth", refusal));
    const person = await signIn(clientFor({ renameOrganization }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    // Act
    await person.click(settings.getByRole("button", { name: "Rename the workspace" }));
    await person.type(settings.getByRole("textbox", { name: "New name for the workspace" }), " Crew");
    await person.click(settings.getByRole("button", { name: "Save" }));

    // Assert
    expect(await settings.findByRole("alert")).toHaveTextContent(refusal);
    expect(screen.getByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
  });

  it("leaves the name as it was when the rename is cancelled", async () => {
    // Arrange
    const renameOrganization = vi.fn();
    const person = await signIn(clientFor({ renameOrganization }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    // Act
    await person.click(settings.getByRole("button", { name: "Rename the workspace" }));
    await person.type(settings.getByRole("textbox", { name: "New name for the workspace" }), " Crew");
    await person.click(settings.getByRole("button", { name: "Cancel" }));

    // Assert
    expect(renameOrganization).not.toHaveBeenCalled();
    expect(settings.getByText("Lumen Studio")).toBeInTheDocument();
  });

  it("says the workspace is the team and anyone with the code joins it, on any email domain", async () => {
    // Arrange
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const settings = await openSettings(person);

    // Assert
    expect(settings.getByText(/This workspace is your team\. Anyone who enters this code joins it, whatever their email domain\./)).toBeInTheDocument();
  });

  it("reports a denied clipboard inside the settings panel that covers the page", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    await person.click(settings.getByRole("button", { name: "Copy code" }));

    expect(await settings.findByRole("alert")).toHaveTextContent(
      "Could not copy. Select the code and copy it manually.",
    );
  });

  it("keeps a board that fails after a successful join clear of the join form", async () => {
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ workspace }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    workspace.mockRejectedValueOnce(new ClientError("transient", "The board is taking a break."));
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    // The join itself succeeded, so the message belongs to the panel, not to
    // the Team group where a refused code is reported.
    const message = await settings.findByText("The board is taking a break.");
    expect(message.closest("details")).toBeNull();
  });

  it("repoints the page at the new workspace's projects after a join", async () => {
    const newWorkspaceProjects = [
      { id: "p9", name: "Migration", createdAt: "2026-08-20T12:00:00.000Z", isArchived: false, isDefault: true },
    ];
    const projects = vi.fn()
      .mockResolvedValueOnce({ projects: pickableProjects, selectedProjectId: null })
      .mockResolvedValue({ projects: newWorkspaceProjects, selectedProjectId: null });
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({
      projects,
      workspace,
      preferences: vi.fn().mockResolvedValue({ scope: "p2", range: "30d" }),
    }));
    await waitFor(() => expect(screen.getByTestId("filing-where")).toHaveTextContent("Client"));

    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    // The old workspace's project is gone, so the page reads everything rather
    // than sending a scope the new workspace will refuse.
    await waitFor(() => expect(screen.getByTestId("filing-where")).toHaveTextContent("All projects"));
    expect(workspace.mock.calls.at(-1)?.[0]).not.toContain("scope=p2");
    expect(settings.queryByRole("alert")).toBeNull();

    await person.click(settings.getByRole("button", { name: "Close settings" }));
    await person.click(screen.getByTestId("filing-change"));
    const picker = within(screen.getByTestId("project-picker"));
    expect(picker.getByRole("radio", { name: /Migration/ })).toBeInTheDocument();
    expect(picker.queryByRole("radio", { name: /Client/ })).toBeNull();
  });

  it("rereads the day for the workspace just joined", async () => {
    const meStats = vi.fn()
      .mockResolvedValueOnce(memberStats)
      .mockResolvedValue({
        ...memberStats,
        projects: [{ project: { id: "b1", name: "Onboarding" }, durationSeconds: 3_600, attributedSeconds: 3_600, unattributedSeconds: 0, sessionCount: 1 }],
      });
    const person = await signIn(clientFor({
      meStats,
      organization: vi.fn()
        .mockResolvedValueOnce({ organization })
        .mockResolvedValue({ organization: { ...organization, id: "00000000-0000-4000-8000-0000000000b2", name: "Nightshift" } }),
    }));
    expect(await within(await screen.findByTestId("project-list")).findByText("General")).toBeInTheDocument();

    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    // /me/stats answers for whichever workspace the viewer is in, so the old
    // one's hours may not sit under the new one's name.
    expect(await within(screen.getByTestId("project-list")).findByText("Onboarding")).toBeInTheDocument();
    expect(within(screen.getByTestId("project-list")).queryByText("General")).toBeNull();
  });

  it("leaves the old workspace's people behind when the viewer joins another", async () => {
    // Arrange
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const person = await signIn(clientFor({ meStats, agentShifts }));
    const board = await openAllStats(person);
    await pickPerson(person, board, "Sam");
    await screen.findByLabelText("Totals for Sam");
    await person.click(screen.getByRole("button", { name: "Close all stats" }));
    const meStatsBeforeJoin = meStats.mock.calls.length;
    const agentShiftsBeforeJoin = agentShifts.mock.calls.length;

    // Act
    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));
    await person.click(settings.getByRole("button", { name: "Close settings" }));
    const reopened = await openAllStats(person);

    // Assert: Sam belongs to the workspace just left, so the page answers for
    // the team again and his id is never sent as a filter the new API refuses.
    expect(await reopened.findByLabelText("Totals")).toBeInTheDocument();
    await waitFor(() => expect(agentShifts.mock.calls.length).toBeGreaterThan(agentShiftsBeforeJoin));
    expect(agentShifts.mock.calls.slice(agentShiftsBeforeJoin).map((call) => queryOf(call).get("userId"))).not.toContain("u1");
    expect(meStats.mock.calls.slice(meStatsBeforeJoin).map((call) => queryOf(call).get("userId"))).not.toContain("u1");
  });

  it("drops the old workspace's project scope even when the new list fails to load", async () => {
    const projects = vi.fn()
      .mockResolvedValueOnce({ projects: pickableProjects, selectedProjectId: null })
      .mockRejectedValue(new ClientError("transient", "The project list is taking a break."));
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({
      projects,
      workspace,
      preferences: vi.fn().mockResolvedValue({ scope: "p2", range: "30d" }),
    }));
    await waitFor(() => expect(workspace.mock.calls.at(-1)?.[0]).toContain("scope=p2"));
    const callsBeforeJoin = workspace.mock.calls.length;

    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));
    await settings.findByText("The project list is taking a break.");

    // The join went through, so p2 is a project of the workspace just left and
    // the new one's API refuses it. Not one request may still carry it.
    await waitFor(() => expect(screen.getByTestId("filing-where")).toHaveTextContent("All projects"));
    await waitFor(() => expect(workspace.mock.calls.length).toBeGreaterThan(callsBeforeJoin));
    const queriesAfterJoin = workspace.mock.calls.slice(callsBeforeJoin).map((call) => call[0] as string);
    expect(queriesAfterJoin.filter((query) => query.includes("scope=p2"))).toEqual([]);
  });

  it("keeps a project list that fails after a successful join clear of the join form", async () => {
    const projects = vi.fn()
      .mockResolvedValueOnce({ projects: pickableProjects, selectedProjectId: null })
      .mockRejectedValue(new ClientError("transient", "The project list is taking a break."));
    const person = await signIn(clientFor({ projects }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    // The code was accepted, so nothing under the form may read as a refusal.
    const message = await settings.findByText("The project list is taking a break.");
    expect(message.closest("details")).toBeNull();
  });

  it("asks the new workspace for a board rather than calling it empty", async () => {
    const projects = vi.fn()
      .mockResolvedValueOnce({ projects: pickableProjects, selectedProjectId: null })
      .mockRejectedValue(new ClientError("transient", "The project list is taking a break."));
    const workspace = vi.fn()
      .mockResolvedValueOnce(workspaceReport)
      .mockRejectedValue(new ClientError("transient", "The board is taking a break."));
    const person = await signIn(clientFor({ projects, workspace }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));
    await settings.findByText("The project list is taking a break.");
    await person.click(settings.getByRole("button", { name: "Close settings" }));

    // The old workspace's people are gone, but nothing has measured the new
    // workspace, so the board may not claim it recorded nothing.
    const board = await openAllStats(person);
    expect(await board.findByText("Could not load hours for this range.")).toBeInTheDocument();
    expect(board.queryByText(/No recorded time in this range yet/)).toBeNull();
  });

  it("takes the old workspace's board down when the join's project refresh fails", async () => {
    const projects = vi.fn()
      .mockResolvedValueOnce({ projects: pickableProjects, selectedProjectId: null })
      .mockRejectedValue(new ClientError("transient", "The project list is taking a break."));
    const workspace = vi.fn()
      .mockResolvedValueOnce(workspaceReport)
      .mockResolvedValue({
        ...workspaceReport,
        members: [
          { rank: 1, user: { id: "u9", name: "Robin" }, activeSeconds: 3_600, agentSeconds: 0, project: null },
          { rank: 2, user: { id: "u8", name: "Jules" }, activeSeconds: 1_800, agentSeconds: 0, project: null },
        ],
      });
    const person = await signIn(clientFor({ projects, workspace }));
    const board = await openAllStats(person);
    expect(await board.findByRole("button", { name: /Sam/ })).toBeInTheDocument();
    await person.click(screen.getByRole("button", { name: "Close all stats" }));

    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));
    await settings.findByText("The project list is taking a break.");
    await person.click(settings.getByRole("button", { name: "Close settings" }));

    // Sam keeps time with the workspace just left; the masthead already names
    // the new one, so its board lists the new one's people instead.
    const reopened = await openAllStats(person);
    expect(await reopened.findByRole("button", { name: /Robin/ })).toBeInTheDocument();
    expect(reopened.queryByRole("button", { name: /Sam/ })).toBeNull();
  });

  it("shows a board that fails on the retired scope after a join inside the panel", async () => {
    const newWorkspaceProjects = [
      { id: "p9", name: "Migration", createdAt: "2026-08-20T12:00:00.000Z", isArchived: false, isDefault: true },
    ];
    const projects = vi.fn()
      .mockResolvedValueOnce({ projects: pickableProjects, selectedProjectId: null })
      .mockResolvedValue({ projects: newWorkspaceProjects, selectedProjectId: null });
    const workspace = vi.fn()
      .mockResolvedValueOnce(workspaceReport)
      .mockRejectedValue(new ClientError("transient", "The board is taking a break."));
    const person = await signIn(clientFor({
      projects,
      workspace,
      preferences: vi.fn().mockResolvedValue({ scope: "p2", range: "30d" }),
    }));
    await waitFor(() => expect(screen.getByTestId("filing-where")).toHaveTextContent("Client"));

    const settings = await openSettings(person);
    await person.type(settings.getByLabelText("Their invite code"), "ZZZZZ-YYYYY");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    // The scope was retired, so the reload runs from the scope effect - and its
    // failure still has to reach the panel that covers the page banner.
    expect(await settings.findByText("The board is taking a break.")).toBeInTheDocument();
  });

  it("lets the download menu keep an Escape press to itself inside the settings panel", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);
    await person.click(settings.getByRole("button", { name: /download/i }));
    expect(settings.getByRole("link", { name: "Download for Windows" })).toBeInTheDocument();

    await person.keyboard("{Escape}");

    expect(settings.queryByRole("link", { name: "Download for Windows" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
  });

  it("waits for today's hours before saying there are none", async () => {
    let releaseStats = (_stats: unknown): void => {};
    const meStats = vi.fn().mockReturnValue(new Promise((resolve) => { releaseStats = resolve; }));
    await signIn(clientFor({ meStats }));
    await screen.findByRole("heading", { name: "Today" });

    // Nothing has been loaded yet, so nothing can be claimed about it - the
    // clock included, where 00:00:00 would be a claim about the hours.
    expect(screen.queryByTestId("today-panel-empty")).not.toBeInTheDocument();
    expect(screen.getByTestId("elapsed-time")).toHaveTextContent("-");
    expect(screen.getByTestId("elapsed-time")).not.toHaveTextContent("00:00:00");
    expect(screen.getByText("Loading hours…")).toBeInTheDocument();

    releaseStats({ ...memberStats, totalDurationSeconds: 0, projects: [], apps: [], byAgent: [], hourly: [] });

    // A day that loaded and holds nothing is a real zero, and reads as one.
    expect(await screen.findByTestId("today-panel-empty")).toBeInTheDocument();
    expect(screen.getByTestId("elapsed-time")).toHaveTextContent("00:00:00");
  });

  it("says the refresh failed rather than emptying the Today card down to its heading", async () => {
    const meStats = vi.fn().mockResolvedValue({
      ...memberStats, totalDurationSeconds: 0, projects: [], apps: [], byAgent: [], hourly: [],
    });
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: pickableProjects, selectedProjectId: null }),
      meStats,
    }));
    expect(await screen.findByTestId("today-panel-empty")).toBeInTheDocument();

    meStats.mockRejectedValueOnce(new ClientError("transient", "Today is taking a break."));
    await person.click(screen.getByTestId("filing-change"));
    await person.click(within(screen.getByTestId("project-picker")).getByRole("radio", { name: /Client/ }));

    expect(await screen.findByText("Could not load today's hours.")).toBeInTheDocument();
  });

  it("keeps the last good rows when the refresh tick fails over an unchanged project", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const meStats = vi.fn().mockResolvedValue(memberStats);
      await signIn(clientFor({ meStats }));
      await screen.findByTestId("session-app-list");

      meStats.mockRejectedValueOnce(new ClientError("transient", "Today is taking a break."));
      await vi.advanceTimersByTimeAsync(TODAY_REFRESH_MS);
      await waitFor(() => expect(meStats).toHaveBeenCalledTimes(2));

      // The question did not change, so the answer on screen is still an answer.
      expect(screen.getByTestId("session-app-list")).toBeInTheDocument();
      expect(screen.queryByText("Could not load today's hours.")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks nothing while the tab is hidden, and catches up the moment it is looked at", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      const meStats = vi.fn().mockResolvedValue(memberStats);
      await signIn(clientFor({ meStats }));
      await screen.findByTestId("session-app-list");
      const afterSignIn = meStats.mock.calls.length;

      // Nobody is reading it, so nobody is served by the rows it would cost.
      // The advance is acted on, because a tick that did fire would otherwise
      // leave its render queued and this count would pass without meaning it.
      visibility.mockReturnValue("hidden");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TODAY_REFRESH_MS * 3);
      });
      expect(meStats).toHaveBeenCalledTimes(afterSignIn);

      // Read again, and the panel is current before it is looked at twice.
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(meStats).toHaveBeenCalledTimes(afterSignIn + 1));
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("still refreshes on its own clock while the tab is being looked at", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const meStats = vi.fn().mockResolvedValue(memberStats);
      await signIn(clientFor({ meStats }));
      await screen.findByTestId("session-app-list");
      const afterSignIn = meStats.mock.calls.length;

      await vi.advanceTimersByTimeAsync(TODAY_REFRESH_MS);
      await waitFor(() => expect(meStats).toHaveBeenCalledTimes(afterSignIn + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the old project's rows when the day fails to load for a newly picked one", async () => {
    const meStats = vi.fn().mockResolvedValue(memberStats);
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: pickableProjects, selectedProjectId: null }),
      meStats,
    }));
    await screen.findByTestId("session-app-list");

    meStats.mockRejectedValueOnce(new ClientError("transient", "Today is taking a break."));
    await person.click(screen.getByTestId("filing-change"));
    await person.click(within(screen.getByTestId("project-picker")).getByRole("radio", { name: /Client/ }));

    // The header now says Client, so General's hours may not sit under it.
    expect(await screen.findByText("Could not load today's hours.")).toBeInTheDocument();
    expect(screen.queryByTestId("session-app-list")).toBeNull();
    expect(screen.queryByTestId("project-list")).toBeNull();
    // The card calls the day unknown, so the biggest thing on the page cannot
    // call it zero in the same breath.
    expect(screen.getByTestId("elapsed-time")).not.toHaveTextContent("00:00:00");
  });

  it("says the day failed without also claiming it was empty", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const meStats = vi.fn().mockResolvedValue({
        ...memberStats, totalDurationSeconds: 0, projects: [], apps: [], byAgent: [], hourly: [],
      });
      await signIn(clientFor({ meStats }));
      expect(await screen.findByTestId("today-panel-empty")).toBeInTheDocument();

      meStats.mockRejectedValueOnce(new ClientError("transient", "Today is taking a break."));
      await vi.advanceTimersByTimeAsync(TODAY_REFRESH_MS);

      // One card cannot call the number unknown and zero in the same breath.
      await waitFor(() => expect(screen.getByText("Could not load today's hours.")).toBeInTheDocument());
      expect(screen.queryByTestId("today-panel-empty")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains how the app works from the dashboard help button", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    await person.click(screen.getByRole("button", { name: "How SIQshift works" }));

    const dialog = screen.getByRole("dialog", { name: "How SIQshift works" });
    expect(dialog).toHaveTextContent("Install the desktop app");
    expect(within(dialog).getByRole("link", { name: /download/i })).toBeInTheDocument();

    // The same story the desktop app's "what's recorded" panel tells.
    expect(dialog).toHaveTextContent("There is no timer to start and none to forget.");
    expect(dialog).toHaveTextContent("Hours are filed under a project.");
    const kept = within(dialog).getByRole("heading", { name: "SIQshift writes down" }).nextElementSibling;
    expect(kept).toHaveTextContent("The name only.");
    // Identity is keyed on the repository and the repository is named by its
    // remote, so the remote leaves the machine too and the sentence says so.
    expect(kept).toHaveTextContent("origin remote URL with any embedded credentials removed");
    expect(kept).toHaveTextContent("Which version of SIQshift this computer runs, shown only to you and your workspace's admins.");
    const never = within(dialog).getByRole("heading", { name: "SIQshift never writes down" }).nextElementSibling;
    expect(never).toHaveTextContent("Not one keystroke.");
    // The remote is a repository name, not browsing, and the never-list says so
    // rather than claiming a category the code no longer honours.
    expect(never).toHaveTextContent("Browsing addresses, history, or page content.");
    expect(never).toHaveTextContent("is not browsing");
    expect(never).toHaveTextContent("Anything you type into a form, chat, or document.");
    expect(never).toHaveTextContent("SIQshift never reaches inside or controls your other apps.");
    expect(dialog).toHaveTextContent("Everyone sees the same numbers.");
    // What counts as active on a Mac, which the home page no longer lists.
    const counted = within(dialog).getByRole("heading", { name: "How time is counted" }).nextElementSibling;
    expect(counted).toHaveTextContent("On a Mac, music on its own does not keep you active. Video and calls do.");
    expect(counted).toHaveTextContent("On a Mac, a live microphone keeps you active on macOS 14 or later.");

    await person.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await person.click(screen.getByRole("button", { name: "How SIQshift works" }));
    await person.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("reloads with device-local instant bounds when the range changes", async () => {
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ workspace }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const callsBefore = workspace.mock.calls.length;
    await person.click(stats.getByRole("button", { name: "7d" }));

    await waitFor(() => expect(workspace.mock.calls.length).toBeGreaterThan(callsBefore));
    const query = new URLSearchParams(workspace.mock.calls.at(-1)?.[0]);
    expect(query.get("fromAt")).not.toBeNull();
    expect(query.get("toExclusiveAt")).not.toBeNull();
  });

  it("asks for everything by sending no bounds on all time", async () => {
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ workspace }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    await person.click(stats.getByRole("button", { name: "All time" }));

    await waitFor(() => expect(workspace).toHaveBeenLastCalledWith(""));
  });

  it("asks every card's report for the range picked, the person's and the agents' too", async () => {
    // Arrange
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const liveAgentSessions = vi.fn().mockResolvedValue({ people: [] });
    const person = await signIn(clientFor({ meStats, agentShifts, liveAgentSessions }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");

    // Act
    await person.click(stats.getByRole("button", { name: "7d" }));

    // Assert: the same bounds on both reads, and the person kept across the change.
    await waitFor(() => {
      const bounds = (mock: { mock: { calls: readonly unknown[][] } }) => {
        const query = queryOf(mock.mock.calls.at(-1));
        return [query.get("fromAt"), query.get("toExclusiveAt"), query.get("userId")];
      };
      const asked = bounds(agentShifts);
      expect(asked[0]).not.toBeNull();
      expect(asked[2]).toBe("u1");
      expect(bounds(meStats)).toEqual(asked);
    });
    // The live read is about now, so the range never reaches it.
    expect(queryOf(liveAgentSessions.mock.calls.at(-1)).has("fromAt")).toBe(false);
  });

  it("sends no bounds to the agents' read on all time, and draws no chart without hourly buckets", async () => {
    // Arrange: an unbounded range gets no hourly series, which is what the
    // server answers; per-hour resolution over all of history means nothing.
    const workspace = vi.fn().mockImplementation((query = "") =>
      Promise.resolve(query === "" ? { ...workspaceReport, hourly: [] } : workspaceReport));
    const agentShifts = vi.fn().mockResolvedValue(agentShiftsResponse);
    const person = await signIn(clientFor({ workspace, agentShifts }));
    const stats = await openAllStats(person);
    await stats.findByRole("region", { name: "Over time" });

    // Act
    await person.click(stats.getByRole("button", { name: "All time" }));

    // Assert: the repos and totals stay put; the chart, which has nothing to plot, goes.
    await waitFor(() => expect(stats.queryByRole("region", { name: "Over time" })).not.toBeInTheDocument());
    await waitFor(() => expect(agentShifts).toHaveBeenLastCalledWith(""));
    expect(await stats.findAllByTestId("shift-group")).toHaveLength(2);
    expect(totalFigure(stats, "Active time")).toHaveTextContent("3h 14m");
  });

  it("draws the range on screen, never an older range's answer that lands late", async () => {
    // Arrange: all time answers only when told to, after the 7-day read asked later.
    const allTime = { ...workspaceReport, activeSeconds: 90_000 };
    const lastSevenDays = { ...workspaceReport, activeSeconds: 1_800 };
    let answerAllTime: ((report: typeof allTime) => void) | undefined;
    const workspace = vi.fn().mockImplementation((query: string = "") => {
      if (query === "") return new Promise((resolve) => { answerAllTime = resolve; });
      const params = new URLSearchParams(query.replace(/^\?/, ""));
      const days = Math.round((Date.parse(params.get("toExclusiveAt")!) - Date.parse(params.get("fromAt")!)) / 86_400_000);
      return Promise.resolve(days === 7 ? lastSevenDays : workspaceReport);
    });
    const person = await signIn(clientFor({ workspace }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await person.click(stats.getByRole("button", { name: "All time" }));

    // Assert: the 30 days already drawn do not stand in for all time.
    expect(stats.queryByLabelText("Totals")).not.toBeInTheDocument();

    // Act
    await person.click(stats.getByRole("button", { name: "7d" }));
    await stats.findByLabelText("Totals");
    await act(async () => answerAllTime?.(allTime));

    // Assert
    expect(stats.getByText(/^Last 7 days · /)).toBeInTheDocument();
    expect(totalFigure(stats, "Active time")).toHaveTextContent(/^30m$/);
  });

  it("uses local calendar midnights across a daylight-saving boundary", () => {
    // 2026-03-08 is the US spring-forward Sunday; the week began Monday the 2nd.
    const now = new Date(2026, 2, 8, 12);
    const query = new URLSearchParams(rangeQuery("7d", now));
    const from = new Date(query.get("fromAt")!);
    const toExclusive = new Date(query.get("toExclusiveAt")!);

    expect(from.getHours()).toBe(0);
    expect(toExclusive.getHours()).toBe(0);
    expect(from.getDate()).toBe(2);
    expect(toExclusive.getDate()).toBe(9);
  });

  it("passes the invite code through sign-up and omits it when blank", async () => {
    const signUp = vi.fn().mockResolvedValue(undefined);
    const person = userEvent.setup();
    render(<App client={clientFor({ signUp })} />);

    await person.click((await screen.findAllByRole("button", { name: "Create account" }))[0]!);
    await person.type(screen.getByLabelText("Name"), "Alex Morgan");
    await person.type(screen.getByLabelText("Email"), "alex@example.com");
    await person.type(screen.getByLabelText("Password"), "long-enough-password");
    await person.type(screen.getByLabelText(/Invite code/), "  ACDEF-GHJKM ");
    await person.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(signUp).toHaveBeenCalledWith({
      email: "alex@example.com",
      password: "long-enough-password",
      name: "Alex Morgan",
      inviteCode: "ACDEF-GHJKM",
    }));
  });

  it("walks a brand-new account through the download step before the dashboard", async () => {
    const person = userEvent.setup();
    render(<App client={clientFor()} />);

    await person.click((await screen.findAllByRole("button", { name: "Create account" }))[0]!);
    await person.type(screen.getByLabelText("Name"), "Alex Morgan");
    await person.type(screen.getByLabelText("Email"), "alex@example.com");
    await person.type(screen.getByLabelText("Password"), "long-enough-password");
    await person.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("heading", { name: /the app/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download for Windows" })).toHaveAttribute("href", windowsInstallerUrl);

    await person.click(screen.getByRole("button", { name: "Skip to your dashboard" }));
    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
  });

  it("names the new workspace when no invite code is given", async () => {
    const signUp = vi.fn().mockResolvedValue(undefined);
    const person = userEvent.setup();
    render(<App client={clientFor({ signUp })} />);

    await person.click((await screen.findAllByRole("button", { name: "Create account" }))[0]!);
    await person.type(screen.getByLabelText("Name"), "Alex Morgan");
    await person.type(screen.getByLabelText("Email"), "alex@example.com");
    await person.type(screen.getByLabelText("Password"), "long-enough-password");
    await person.type(screen.getByLabelText(/Workspace name/), "  Lumen Studio  ");
    await person.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(signUp).toHaveBeenCalledWith({
      email: "alex@example.com",
      password: "long-enough-password",
      name: "Alex Morgan",
      workspaceName: "Lumen Studio",
    }));
  });

  it("hides the workspace name field once an invite code is entered", async () => {
    const person = userEvent.setup();
    render(<App client={clientFor()} />);

    await person.click((await screen.findAllByRole("button", { name: "Create account" }))[0]!);
    expect(screen.getByLabelText(/Workspace name/)).toBeInTheDocument();

    await person.type(screen.getByLabelText(/Invite code/), "ACDEF-GHJKM");
    expect(screen.queryByLabelText(/Workspace name/)).not.toBeInTheDocument();
  });

  it("takes a returning account straight to the dashboard", async () => {
    await signIn(clientFor());

    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /the app/i })).not.toBeInTheDocument();
  });

  it("restores a live session on load and skips the sign-in form", async () => {
    const client = clientFor({ restoreSession: vi.fn().mockResolvedValue(true) });
    render(<App client={client} />);

    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Sign in" })).not.toBeInTheDocument();
  });

  it("returns to sign-in with a readable message when the session expires", async () => {
    const client = clientFor({
      workspace: vi.fn().mockRejectedValue(new ClientError("auth", "Your session expired. Sign in again.")),
    });
    // Each time the page changes, whether the sign-in window holding the
    // message is open: a message in a window not yet open leaves only the
    // landing page on screen.
    const dialogOpenWithMessage: boolean[] = [];
    const observer = new MutationObserver(() => {
      for (const message of screen.queryAllByText(/session expired/)) {
        dialogOpenWithMessage.push(message.closest("dialog")?.open === true);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    await signIn(client);

    expect(await screen.findByText(/session expired/)).toBeInTheDocument();
    observer.disconnect();
    expect(dialogOpenWithMessage).not.toContain(false);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("keeps the dashboard up and reports a transient failure without signing out", async () => {
    const client = clientFor({
      workspace: vi.fn().mockRejectedValue(new ClientError("transient", "The server is unavailable. Try again shortly.")),
    });
    await signIn(client);

    expect(await screen.findByText(/unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Sign in" })).not.toBeInTheDocument();
  });

  it("shows an actionable error for a wrong password and stays on the form", async () => {
    const signInMock = vi.fn().mockRejectedValue(new ClientError("auth", "Incorrect email or password."));
    await signIn(clientFor({ signIn: signInMock }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect email or password.");
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("keeps the workspace on screen when the API refuses the report calls", async () => {
    // The live failure: a deployed API that predates the instant-bound filters
    // 400s both report calls. Promise.all threw the successful /organization
    // away with them, so a server-side refusal read as an empty account.
    const refused = () => new ClientError("validation", "The server would not accept that request.");
    const person = await signIn(clientFor({
      workspace: vi.fn().mockRejectedValue(refused()),
      meStats: vi.fn().mockRejectedValue(refused()),
    }));

    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    expect(await screen.findByText(/would not accept/)).toBeInTheDocument();
    const settings = await openSettings(person);
    expect(await settings.findByText("ACDEF-GHJKM")).toBeInTheDocument();
  });

  it("distinguishes a board that failed to load from a range with nothing in it", async () => {
    // Arrange
    const refused = () => new ClientError("validation", "The server would not accept that request.");
    const person = await signIn(clientFor({
      workspace: vi.fn().mockRejectedValue(refused()),
      meStats: vi.fn().mockRejectedValue(refused()),
    }));

    // Act
    const stats = await openAllStats(person);

    // Assert: a zero total is a claim about the data; nothing was loaded to claim it from.
    expect(await stats.findByText("Could not load hours for this range.")).toBeInTheDocument();
    expect(stats.queryByText(/No recorded time in this range yet/)).not.toBeInTheDocument();
    expect(stats.queryByLabelText(/^Totals/)).not.toBeInTheDocument();
  });

  it("says a person's hours failed to load without calling them zero, and keeps the way back", async () => {
    // Arrange: only a read for one person is refused.
    const refused = new ClientError("validation", "The server would not accept that request.");
    const meStats = vi.fn().mockImplementation((query = "") =>
      queryOf([query]).has("userId") ? Promise.reject(refused) : Promise.resolve(memberStats));
    const person = await signIn(clientFor({ meStats }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await pickPerson(person, stats, "Sam");

    // Assert
    expect(await stats.findByRole("alert")).toHaveTextContent("Could not load this person's hours for this range.");
    for (const label of ["Active time", "Agent time"]) {
      expect(totalFigure(stats, label, "Sam")).toHaveTextContent(/^-$/);
    }
    // The agents' own read did not fail, so it is still drawn.
    expect(stats.getAllByTestId("shift-group")).toHaveLength(2);
    // The board that picked Sam is still there to unpick him with.
    expect(stats.getByRole("button", { name: "Everyone" })).toBeInTheDocument();
  });

  it("says so plainly when a range has no recorded time", async () => {
    // Arrange: a workspace of one, so the page is that person's.
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue(quietWorkspace),
      meStats: vi.fn().mockResolvedValue({ ...memberStats, totalDurationSeconds: 0, activeSeconds: 0, agentSeconds: 0, projects: [], apps: [], byAgent: [] }),
    }));

    // Act: the home screen says it about today, in the desktop app's own words.
    expect(await screen.findByTestId("today-panel-empty")).toHaveTextContent("Nothing has been added up yet.");
    const stats = await openAllStats(person);

    // Assert
    expect(await stats.findByText(/No recorded time in this range yet/)).toBeInTheDocument();
  });

  it("keeps the install hint beside a roster-only zero row", async () => {
    // Arrange: two people, so there is a board to draw the zero row on.
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue({
        ...quietWorkspace,
        members: [...quietWorkspace.members, { rank: 2, user: { id: "u1", name: "Sam" }, activeSeconds: 0, agentSeconds: 0, project: null }],
      }),
    }));

    // Act
    const board = await openAllStats(person);

    // Assert
    expect(await board.findByText(/No recorded time in this range yet/)).toBeInTheDocument();
    expect(await board.findByRole("row", { name: /Alex/ })).toHaveTextContent("0s");
  });

  it("claims the first admin role once on sign-in and swallows the existing-admin refusal", async () => {
    const claimAdmin = vi.fn().mockRejectedValue(new ClientError("validation", "A workspace administrator already exists."));
    await signIn(clientFor({ claimAdmin }));

    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    expect(claimAdmin).toHaveBeenCalledTimes(1);
    // A 409 once an admin exists is a silent no-op, never an error on screen.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/administrator already exists/)).not.toBeInTheDocument();
  });

  it("shows the person picked with agent tools folded into named rows", async () => {
    // Arrange
    const person = await signIn(clientFor());
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await pickPerson(person, stats, "Alex");
    const apps = within(await stats.findByRole("region", { name: "Apps" }));

    // Assert: their totals and apps, with no card splitting their active time
    // by how many agents ran.
    expect(totalFigure(stats, "Active time", "Alex")).toHaveTextContent("2h 00m");
    expect(stats.queryByRole("region", { name: "Active time, by agents running" })).not.toBeInTheDocument();
    expect(stats.queryByText("No agent running")).not.toBeInTheDocument();
    expect(stats.queryByText(/while away|Total agent time/)).not.toBeInTheDocument();
    // claude.exe reads as the tool it is, so the team sees Claude usage plainly.
    expect(apps.getByText("Claude Code")).toBeInTheDocument();
    expect(apps.getByText("VS Code")).toBeInTheDocument();
    expect(stats.queryByRole("region", { name: "Projects" })).not.toBeInTheDocument();
    expect(stats.queryByTestId("unattributed-foot")).not.toBeInTheDocument();
  });

  it("states the agent time limit word for word, once, on the one page", async () => {
    // Arrange
    const person = await signIn(clientFor());
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    const note = stats.getByTestId("agent-time-limit");

    // Assert
    expect(note).toHaveTextContent(
      "A shift that goes 30 minutes without activity stops counting and cannot resume; later work in that session is not included.",
    );
    expect(stats.getAllByTestId("agent-time-limit")).toHaveLength(1);
  });

  it("names the project a session was filed under in the history, also when nothing named one", async () => {
    const sessionRow = {
      user: { id: "u2", name: "Alex" },
      project: { id: "p1", name: "General" },
      description: null,
      status: "stopped",
      startedAt: "2026-08-06T15:00:00.000Z",
      stoppedAt: "2026-08-06T16:00:00.000Z",
      idleSeconds: 0,
      durationSeconds: 3_600,
    };
    const person = await signIn(clientFor({
      report: vi.fn().mockResolvedValue({
        rows: [
          { ...sessionRow, id: "00000000-0000-4000-8000-000000000701", attribution: "default", attributedSeconds: 0, unattributedSeconds: 3_600 },
          { ...sessionRow, id: "00000000-0000-4000-8000-000000000702", attribution: "agent", attributedSeconds: 3_600, unattributedSeconds: 0 },
        ],
        totalDurationSeconds: 7_200,
        filters: {},
        pagination: { page: 1, pageSize: 25, totalRows: 2, totalPages: 1 },
      }),
    }));

    const stats = await openAllStats(person);
    const drawer = stats.getByText(/Recent sessions/).closest("details")!;
    await person.click(within(drawer).getByText(/Recent sessions/));
    const table = await within(drawer).findByRole("table");
    const projectCells = within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[1]!.textContent);
    expect(projectCells).toEqual(["General", "General"]);
  });

  it("renders an older API response that lacks the hourly series", async () => {
    // Arrange
    const olderStats = { ...memberStats, hourly: undefined } as unknown as MeStatsResponse;
    const person = await signIn(clientFor({ meStats: vi.fn().mockResolvedValue(olderStats) }));
    expect(await screen.findByRole("heading", { name: "Lumen Studio" })).toBeInTheDocument();
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await pickPerson(person, stats, "Alex");

    // Assert
    expect(await stats.findByLabelText("Totals for Alex")).toBeInTheDocument();
    expect(totalFigure(stats, "Active time", "Alex")).toHaveTextContent("2h 00m");
    expect(stats.queryByTestId("work-chart")).not.toBeInTheDocument();
    expect(stats.queryByRole("region", { name: "Over time" })).not.toBeInTheDocument();
  });

  it("draws the lines as real path geometry once the API sends buckets", async () => {
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue(workspaceOfOne),
      meStats: vi.fn().mockResolvedValue({
        ...memberStats,
        hourly: [
          { hourStart: "2026-08-15T09:00:00.000Z", activeSeconds: 600, agentSeconds: 300, inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null },
          { hourStart: "2026-08-15T10:00:00.000Z", activeSeconds: 1_800, agentSeconds: 900, inputTokens: 12_000, outputTokens: 800, cacheCreationInputTokens: 400, cacheReadInputTokens: 60_000 },
          { hourStart: "2026-08-15T11:00:00.000Z", activeSeconds: 300, agentSeconds: 0, inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null },
        ],
      }),
    }));

    const stats = await openAllStats(person);
    // Pin the series by their hooks, never by a path count: gradient areas
    // are paths too. The chart must emit <path d="M… L…"> elements, not
    // polylines fed a path string: `points` cannot parse path commands, so a
    // polyline would hold zero points and the graph would be an empty frame.
    const graph = await stats.findByTestId("work-chart");
    const agentLine = graph.querySelector('path[data-series="agent"]');
    const activeLine = graph.querySelector('path[data-series="active"]');
    expect(agentLine).not.toBeNull();
    expect(activeLine).not.toBeNull();
    for (const line of [agentLine, activeLine]) {
      const d = line!.getAttribute("d")!;
      expect(d).toMatch(/^M\d/);
      expect(d).toContain("L");
    }
    // Geometry is measured, not just present: the busiest hour must plot
    // highest (smallest y), and an empty hour must sit on the baseline.
    const points = [...agentLine!.getAttribute("d")!.matchAll(/[ML]([\d.]+),([\d.]+)/g)]
      .map((match) => ({ x: Number(match[1]), y: Number(match[2]) }));
    expect(points).toHaveLength(3);
    expect(points[1]!.y).toBeLessThan(points[0]!.y);
    expect(points[2]!.y).toBeGreaterThan(points[1]!.y);
  });

  // Issue 101: the lines are time and only time, the person in gray against
  // agents in green, even when the hours the API sends still carry tokens.
  // Tokens are drawn only from the agents' own read, as bars.
  it("draws exactly two lines, active and agent, and no token series from the hours", async () => {
    // Arrange
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue(workspaceOfOne),
      meStats: vi.fn().mockResolvedValue({
        ...memberStats,
        hourly: [
          { hourStart: "2026-08-15T09:00:00.000Z", activeSeconds: 600, agentSeconds: 300, inputTokens: 4_000, outputTokens: 200, cacheCreationInputTokens: 0, cacheReadInputTokens: 8_000 },
          { hourStart: "2026-08-15T10:00:00.000Z", activeSeconds: 1_800, agentSeconds: 900, inputTokens: 12_000, outputTokens: 800, cacheCreationInputTokens: 400, cacheReadInputTokens: 60_000 },
        ],
      }),
    }));

    // Act
    const stats = await openAllStats(person);
    const chart = within(await stats.findByRole("region", { name: "Over time" }));
    const graph = await chart.findByTestId("work-chart");

    // Assert: no token key and no bar either, since the server sent no token bars.
    const series = [...graph.querySelectorAll("path[data-series]")].map((line) => line.getAttribute("data-series"));
    expect(series).toEqual(["agent", "active"]);
    expect(chart.queryByRole("button", { name: "Tokens" })).not.toBeInTheDocument();
    expect(graph.querySelector("[data-bar]")).toBeNull();
    expect(graph).not.toHaveTextContent(/token/i);
  });

  // The Overlord's card, to the minute: 1h56m recorded, 37m active, no agent
  // time measured anywhere in the window. Recorded session time is not part of
  // this page at all: no total, no note under the totals, no Quiet time row.
  it("leaves recorded session time off a person's page", async () => {
    // Arrange
    const person = await signIn(clientFor({
      workspace: vi.fn().mockResolvedValue(workspaceOfOne),
      meStats: vi.fn().mockResolvedValue({
        ...memberStats,
        totalDurationSeconds: 6_960,
        activeSeconds: 2_220,
        agentSeconds: 0,
        concurrency: { t0Seconds: 2_220, t1Seconds: 0, t2Seconds: 0, t3PlusSeconds: 0, awaySeconds: 0 },
        byAgent: [],
        projects: [
          { project: { id: "p2", name: "Atlas Portal" }, durationSeconds: 5_640, attributedSeconds: 5_640, unattributedSeconds: 0, sessionCount: 2 },
          { project: { id: "p1", name: "General" }, durationSeconds: 1_320, attributedSeconds: 0, unattributedSeconds: 1_320, sessionCount: 1 },
        ],
        apps: [
          { processName: "WindowsTerminal.exe", durationSeconds: 1_200 },
          { processName: "chrome.exe", durationSeconds: 720 },
          { processName: "explorer.exe", durationSeconds: 300 },
        ],
      }),
    }));

    // Act
    const stats = await openAllStats(person);
    const apps = within(await stats.findByRole("region", { name: "Apps" }));

    // Assert: presence is the only time stated, and the app list is just the apps.
    expect(totalFigure(stats, "Active time", "Alex")).toHaveTextContent("37m");
    expect(stats.queryByText("Recorded time")).not.toBeInTheDocument();
    expect(stats.queryByText(/^Recorded: /)).not.toBeInTheDocument();
    expect(stats.queryByText(/away from the keyboard/)).not.toBeInTheDocument();
    expect(stats.queryByRole("region", { name: "Projects" })).not.toBeInTheDocument();
    expect(stats.queryByText("Atlas Portal")).not.toBeInTheDocument();
    expect(apps.queryByText("Quiet time")).not.toBeInTheDocument();
    expect(apps.getAllByRole("listitem")).toHaveLength(3);
  });

  it.each([
    ["the team's", undefined],
    ["a person's", "Sam"],
  ])("draws no Recorded time or Recorded note under %s totals", async (_whose, personName) => {
    // Arrange
    const person = await signIn(clientFor({ meStats: vi.fn().mockImplementation(meStatsPerPerson) }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    if (personName !== undefined) {
      await pickPerson(person, stats, personName);
      await stats.findByLabelText(`Totals for ${personName}`);
    }

    // Assert: Sam's 2h 30m recorded against 1h 30m active would have named a gap.
    expect(stats.queryByText("Recorded time")).not.toBeInTheDocument();
    expect(stats.queryByText(/^Recorded: /)).not.toBeInTheDocument();
    expect(stats.queryByText(/away from the keyboard/)).not.toBeInTheDocument();
  });

  it("points every card at the person picked on the board", async () => {
    // Arrange
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const person = await signIn(clientFor({ meStats, agentShifts }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await pickPerson(person, stats, "Sam");

    // Assert: both reads are asked for Sam, over the range on screen.
    expect(await stats.findByLabelText("Totals for Sam")).toBeInTheDocument();
    await waitFor(() => expect(queryOf(agentShifts.mock.calls.at(-1)).get("userId")).toBe("u1"));
    expect(queryOf(meStats.mock.calls.at(-1)).get("userId")).toBe("u1");
    expect(queryOf(meStats.mock.calls.at(-1)).get("fromAt")).not.toBeNull();
    expect(queryOf(agentShifts.mock.calls.at(-1)).get("fromAt")).not.toBeNull();
    // Every total is Sam's own, none of the team's or the viewer's.
    await waitFor(() => expect(totalFigure(stats, "Tokens", "Sam")).toHaveTextContent("42k"));
    expect(totalFigure(stats, "Active time", "Sam")).toHaveTextContent("1h 30m");
    expect(totalFigure(stats, "Agent time", "Sam")).toHaveTextContent("2h 00m");
    // And so is every card under them.
    expect(within(stats.getByRole("region", { name: "Apps" })).getByText("VS Code")).toBeInTheDocument();
    expect(within(stats.getByRole("region", { name: "Agents" })).getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Pi1 shift42k30m"]);
    expect(stats.getAllByTestId("shift-group")).toHaveLength(1);
    // The board stays the whole team's, with the picked row marked.
    expect(within(stats.getByRole("table", { name: "People" })).getAllByRole("row")).toHaveLength(3);
    expect(stats.getByRole("button", { name: "Show Sam's work" })).toHaveAttribute("aria-pressed", "true");
    expect(stats.getByRole("button", { name: "Show Alex's work" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows who the page answers for, and returns to the team from the Everyone button", async () => {
    // Arrange
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const person = await signIn(clientFor({ meStats, agentShifts }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");
    expect(stats.getByText("Sam", { selector: ".tv-subject-name" })).toBeInTheDocument();

    // Act
    await person.click(stats.getByRole("button", { name: "Everyone" }));

    // Assert: the team's numbers are back, and the agents are asked about no one in particular.
    expect(await stats.findByLabelText("Totals")).toBeInTheDocument();
    expect(stats.queryByLabelText("Totals for Sam")).not.toBeInTheDocument();
    expect(stats.queryByRole("button", { name: "Everyone" })).not.toBeInTheDocument();
    expect(totalFigure(stats, "Active time")).toHaveTextContent("3h 14m");
    expect(totalFigure(stats, "Agent time")).toHaveTextContent("3h 00m");
    await waitFor(() => expect(queryOf(agentShifts.mock.calls.at(-1)).has("userId")).toBe(false));
    expect(stats.queryByRole("region", { name: "Apps" })).not.toBeInTheDocument();
    expect(stats.queryByRole("region", { name: "Active time, by agents running" })).not.toBeInTheDocument();
  });

  it("toggles back to the team when the picked row is picked again", async () => {
    // Arrange
    const person = await signIn(clientFor({ meStats: vi.fn().mockImplementation(meStatsPerPerson) }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");

    // Act
    await pickPerson(person, stats, "Sam");

    // Assert
    expect(await stats.findByLabelText("Totals")).toBeInTheDocument();
    expect(stats.getByRole("button", { name: "Show Sam's work" })).toHaveAttribute("aria-pressed", "false");
  });

  it("picks the viewer like anyone else, offering no special way back to themselves", async () => {
    // Arrange
    const person = await signIn(clientFor());
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await pickPerson(person, stats, "Alex");

    // Assert
    expect(await stats.findByLabelText("Totals for Alex")).toBeInTheDocument();
    expect(stats.getByText("You", { selector: ".tv-subject .tv-you" })).toBeInTheDocument();
    expect(stats.queryByRole("button", { name: "Show my own" })).not.toBeInTheDocument();
  });

  it("lets a stranded account join a teammate's workspace and reloads", async () => {
    const joinOrganization = vi.fn().mockResolvedValue(undefined);
    const organizationCall = vi.fn().mockResolvedValue({ organization });
    const person = await signIn(clientFor({
      joinOrganization,
      organization: organizationCall,
      workspace: vi.fn().mockResolvedValue(workspaceOfOne),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    await person.type(settings.getByLabelText("Their invite code"), "acdef-ghjkm");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    await waitFor(() => expect(joinOrganization).toHaveBeenCalledWith("acdef-ghjkm"));
    // The dashboard reloads so the new workspace replaces the old one on screen.
    await waitFor(() => expect(organizationCall.mock.calls.length).toBeGreaterThan(1));
  });

  it("explains why an account with recorded time cannot move", async () => {
    const joinOrganization = vi.fn().mockRejectedValue(
      new ClientError("validation", "This account already recorded time here, so it cannot move."),
    );
    const person = await signIn(clientFor({
      joinOrganization,
      workspace: vi.fn().mockResolvedValue(workspaceOfOne),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    await person.type(settings.getByLabelText("Their invite code"), "ACDEF-GHJKM");
    await person.click(settings.getByRole("button", { name: "Join this team" }));

    // A refused code is the Team group's own business, beside the form that
    // sent it.
    const refusal = await settings.findByText(/cannot move/);
    expect(refusal.closest("details")).not.toBeNull();
  });
});

describe("the home screen", () => {
  it("leads with today's total under today's date, the way the app does", async () => {
    await signIn(clientFor());

    await screen.findByRole("heading", { name: "Lumen Studio" });
    // The clock is the page: one accumulated figure for the day, and the date
    // it belongs to above it.
    await waitFor(() => expect(screen.getByTestId("elapsed-time")).toHaveTextContent("02:00:00"));
    const today = new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
    expect(screen.getByRole("heading", { name: today })).toBeInTheDocument();
  });

  it("reads today alone, for the viewer, whatever range All stats is set to", async () => {
    const meStats = vi.fn().mockResolvedValue(memberStats);
    await signIn(clientFor({ meStats, preferences: vi.fn().mockResolvedValue({ scope: "all", range: "90d" }) }));
    // The clock renders before the stored preferences land, so the assertion
    // waits for the read itself rather than for the element it fills.
    await waitFor(() => expect(meStats).toHaveBeenCalled());

    const query = new URLSearchParams((meStats.mock.calls[0]?.[0] as string).replace(/^\?/, ""));
    const from = new Date(query.get("fromAt")!);
    const toExclusive = new Date(query.get("toExclusiveAt")!);
    // One local day, not the stored 90-day range: the heading names a date,
    // so the number under it has to be that date's.
    expect(toExclusive.getTime() - from.getTime()).toBe(24 * 60 * 60 * 1_000);
    expect(from.getHours()).toBe(0);
    expect(query.has("userId")).toBe(false);
  });

  it("gives each app the desktop's meter row: a mark, the name, its share, its duration", async () => {
    await signIn(clientFor());

    const rows = within(await screen.findByTestId("session-app-list")).getAllByRole("listitem");
    // An agent CLI reads as the tool it is, with its runtime mark, and the
    // heaviest row anchors the bars at 100%.
    expect(rows[0]).toHaveTextContent("Claude Code");
    expect(rows[0]!.querySelector(".agent-mark")).not.toBeNull();
    expect(rows[0]!.querySelector<HTMLElement>(".meter-bar")?.style.getPropertyValue("--share")).toBe("100%");
    expect(rows[1]).toHaveTextContent("VS Code");
    expect(rows[1]!.querySelector<HTMLElement>(".meter-bar")?.style.getPropertyValue("--share")).toBe("50%");
    for (const row of rows.slice(0, 2)) {
      expect(row).toHaveClass("meter-row");
      expect(row.children).toHaveLength(4);
    }
  });

  it("names the day's unaccounted minutes as quiet time rather than losing them", async () => {
    await signIn(clientFor());

    // 2h recorded against 1h30m in front of an app: the difference is a row,
    // not a column that quietly does not add up.
    const quiet = await screen.findByTestId("quiet-row");
    expect(quiet).toHaveTextContent("Quiet time");
    expect(quiet).toHaveTextContent("30m");
  });

  it("files the day under its projects, each with its share of the total", async () => {
    await signIn(clientFor());

    const rows = within(await screen.findByTestId("project-list")).getAllByRole("listitem");
    // The half hour nothing named a project for was filed under General and
    // counts as General's, so the day is one row.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("General");
    expect(rows[0]).toHaveTextContent("2h 00m");
    expect(rows[0]!.querySelector<HTMLElement>(".meter-bar")?.style.getPropertyValue("--share")).toBe("100%");
  });

  it("plots the day's hours against its agents on the home screen", async () => {
    await signIn(clientFor({
      meStats: vi.fn().mockResolvedValue({
        ...memberStats,
        hourly: [
          { hourStart: "2026-08-15T09:00:00.000Z", activeSeconds: 600, agentSeconds: 300, inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null },
          { hourStart: "2026-08-15T10:00:00.000Z", activeSeconds: 1_800, agentSeconds: 900, inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null },
        ],
      }),
    }));

    const graph = await within(await screen.findByRole("region", { name: "Today" })).findByTestId("hourly-graph");
    expect(graph.querySelector('path[data-series="agent"]')).not.toBeNull();
    expect(graph.querySelector('path[data-series="human"]')).not.toBeNull();
    expect(graph).toHaveTextContent("You");
  });
});

describe("getting the desktop app", () => {
  it("leaves the hero to the download and the header to Sign in and Sign up alone", async () => {
    // Arrange
    render(<App client={clientFor()} />);

    // Act
    const hero = within(await screen.findByRole("region", { name: /Measure the work/ }));
    const header = within(screen.getByRole("navigation", { name: "SIQshift navigation" }));

    // Assert
    expect(hero.queryByRole("button", { name: /Create account|Log in|Sign in|Sign up/ })).not.toBeInTheDocument();
    expect(header.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(header.getByRole("button", { name: "Sign up" })).toBeInTheDocument();
    expect(header.getAllByRole("button")).toHaveLength(2);
    expect(header.queryAllByRole("link")).toHaveLength(0);
  });

  it.each([
    { control: "Sign in", dialogName: "Sign in" },
    { control: "Sign up", dialogName: "Create your account" },
  ])("opens the $dialogName window from the header's $control", async ({ control, dialogName }) => {
    // Arrange
    const person = userEvent.setup();
    render(<App client={clientFor()} />);
    const header = within(await screen.findByRole("navigation", { name: "SIQshift navigation" }));

    // Act
    await person.click(header.getByRole("button", { name: control }));

    // Assert
    expect(screen.getByRole("dialog", { name: dialogName })).toBeInTheDocument();
  });

  it("offers the password reset beside sign-in and not beside sign-up", async () => {
    // Arrange
    const person = userEvent.setup();
    render(<App client={clientFor()} />);
    const header = within(await screen.findByRole("navigation", { name: "SIQshift navigation" }));

    // Act
    await person.click(header.getByRole("button", { name: "Sign in" }));
    const signInDialog = within(screen.getByRole("dialog", { name: "Sign in" }));
    const forgot = signInDialog.getByRole("link", { name: "Forgot password?" });
    await person.click(signInDialog.getByRole("button", { name: "New here? Create an account" }));

    // Assert
    expect(forgot).toHaveAttribute("href", "/forgot-password");
    expect(within(screen.getByRole("dialog", { name: "Create your account" })).queryByRole("link", { name: "Forgot password?" })).not.toBeInTheDocument();
  });

  it("opens the Sign in window and clears the address when it is sent back to sign in", async () => {
    // Arrange
    window.history.replaceState(null, "", "/?sign-in");

    // Act
    render(<App client={clientFor()} />);

    // Assert
    expect(await screen.findByRole("dialog", { name: "Sign in" })).toBeInTheDocument();
    expect(window.location.pathname + window.location.search).toBe("/");
  });

  it("leaves the sign-in window shut when nobody asked for it", async () => {
    // Arrange
    window.history.replaceState(null, "", "/");

    // Act
    render(<App client={clientFor()} />);
    await screen.findByRole("navigation", { name: "SIQshift navigation" });

    // Assert
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("offers both signed installers in the landing hero before sign-in, never the unsigned test release", async () => {
    // Arrange
    const { container } = render(<App client={clientFor()} />);

    // Act
    const hero = within(await screen.findByRole("region", { name: /Measure the work/ }));

    // Assert
    expect(hero.getByRole("tablist", { name: "Choose your computer" })).toBeInTheDocument();
    expect(hero.getByRole("link", { name: "Download for Windows" })).toHaveAttribute("href", windowsInstallerUrl);
    expect(container.querySelector(`.landing-install a[href="${macInstallerUrl}"]`)).not.toBeNull();
    expect(container.querySelector('a[href*="unsigned-latest"]')).toBeNull();
    // The dashboard's masthead menu stays on the dashboard.
    expect(container.querySelector(".download-menu, .download-corner")).toBeNull();
  });

  it("keeps the same installer one pill wide in the dashboard masthead", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const trigger = screen.getByRole("button", { name: /download/i });
    expect(trigger.closest(".masthead-actions")).not.toBeNull();
    // Nothing of the download's own is in the header row until it is asked for.
    expect(screen.queryByRole("link", { name: /installer|download/i })).not.toBeInTheDocument();

    await person.click(trigger);
    expect(screen.getByRole("link", { name: "Download for Windows" }))
      .toHaveAttribute("href", windowsInstallerUrl);
  });

  it("hands out one installer everywhere, including from the help dialog", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });
    await person.click(screen.getByRole("button", { name: "How SIQshift works" }));

    const dialog = screen.getByRole("dialog", { name: "How SIQshift works" });
    expect(within(dialog).getByRole("link", { name: "Download for Windows" }))
      .toHaveAttribute("href", windowsInstallerUrl);
  });
});

describe("project management", () => {
  const webProjects = [
    { id: "p1", name: "General", createdAt: "2026-08-10T12:00:00.000Z", isArchived: false, isDefault: true },
    { id: "p2", name: "Client", createdAt: "2026-08-11T12:00:00.000Z", isArchived: false, isDefault: false },
  ];

  it("drops the Unassigned scope and reads a stored unassigned as everything", async () => {
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({
      preferences: vi.fn().mockResolvedValue({ scope: "unassigned", range: "30d" }),
      workspace,
    }));

    // The filing header says where the page is pointed, in the desktop app's
    // own line above the clock.
    await waitFor(() => expect(screen.getByTestId("filing-where")).toHaveTextContent("All projects"));
    await person.click(screen.getByTestId("filing-change"));
    const picker = within(screen.getByTestId("project-picker"));
    expect(picker.getByRole("radio", { name: /All projects/ })).toHaveAttribute("aria-checked", "true");
    expect(picker.queryByRole("radio", { name: "Unassigned" })).not.toBeInTheDocument();
    // The board fetched the unscoped view rather than passing "unassigned" through.
    await waitFor(() => {
      const query = workspace.mock.calls.at(-1)?.[0] ?? "";
      expect(query).not.toContain("scope=unassigned");
      expect(query).not.toContain("scope=");
    });
  });

  it("points every surface at one project when the filing header picks one", async () => {
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const meStats = vi.fn().mockResolvedValue(memberStats);
    const agentShifts = vi.fn().mockResolvedValue(agentShiftsResponse);
    const liveAgentSessions = vi.fn().mockResolvedValue({ people: [] });
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      workspace,
      meStats,
      agentShifts,
      liveAgentSessions,
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    await person.click(screen.getByTestId("filing-change"));
    await person.click(within(screen.getByTestId("project-picker")).getByRole("radio", { name: /Client/ }));
    await openAllStats(person);

    expect(screen.getByTestId("filing-where")).toHaveTextContent("Client");
    await waitFor(() => expect(workspace.mock.calls.at(-1)?.[0]).toContain("scope=p2"));
    await waitFor(() => expect(meStats.mock.calls.at(-1)?.[0]).toContain("scope=p2"));
    await waitFor(() => expect(agentShifts.mock.calls.at(-1)?.[0]).toContain("scope=p2"));
    await waitFor(() => expect(liveAgentSessions.mock.calls.at(-1)?.[0]).toContain("scope=p2"));
  });

  it("renames a project from the settings panel", async () => {
    const updateProject = vi.fn().mockResolvedValue(webProjects[1]);
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      updateProject,
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    const row = settings.getByText("Client").closest("li");
    await person.click(within(row as HTMLElement).getByRole("button", { name: "Rename" }));
    const field = settings.getByLabelText("New name for Client");
    await person.clear(field);
    await person.type(field, "Client work");
    await person.click(settings.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(updateProject).toHaveBeenCalledWith("p2", { name: "Client work" }));
  });

  it("rereads the day so a renamed project is not called two names at once", async () => {
    const meStats = vi.fn()
      .mockResolvedValueOnce(memberStats)
      .mockResolvedValue({
        ...memberStats,
        projects: [{ project: { id: "p1", name: "Ops" }, durationSeconds: 7_200, attributedSeconds: 5_400, unattributedSeconds: 1_800, sessionCount: 3 }],
      });
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      updateProject: vi.fn().mockResolvedValue({ ...webProjects[0], name: "Ops" }),
      meStats,
    }));
    expect(await within(await screen.findByTestId("project-list")).findByText("General")).toBeInTheDocument();
    const settings = await openSettings(person);

    const row = settings.getByText("General").closest("li");
    await person.click(within(row as HTMLElement).getByRole("button", { name: "Rename" }));
    const field = settings.getByLabelText("New name for General");
    await person.clear(field);
    await person.type(field, "Ops");
    await person.click(settings.getByRole("button", { name: "Save" }));

    // The meter row names the project from the day's own response, so the day
    // has to be reread at the same moment the header is.
    expect(await within(screen.getByTestId("project-list")).findByText("Ops")).toBeInTheDocument();
  });

  it("tags the default project and hides its delete button", async () => {
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const defaultRow = within(settings.getByTestId("project-manage-list")).getByText("General").closest("li");
    expect(defaultRow).not.toBeNull();
    expect(within(defaultRow as HTMLElement).getByText("default")).toBeInTheDocument();
    expect(within(defaultRow as HTMLElement).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();

    const otherRow = within(dialog).getByText("Client").closest("li");
    expect(otherRow).not.toBeNull();
    expect(within(otherRow as HTMLElement).getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("deletes an empty project on the click, with no confirmation panel", async () => {
    const deleteProject = vi.fn().mockResolvedValue(undefined);
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      projectUsage: vi.fn().mockResolvedValue({ sessionCount: 0, durationSeconds: 0, agentSessionCount: 0, agentCount: 0 }),
      deleteProject,
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);

    const otherRow = settings.getByText("Client").closest("li");
    await person.click(within(otherRow as HTMLElement).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteProject).toHaveBeenCalledWith("p2", { reassignTo: null }));
    expect(settings.queryByText("What happens to its sessions?")).not.toBeInTheDocument();
  });

  it("shows counts and a move-or-delete choice instead of a typed name", async () => {
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      projectUsage: vi.fn().mockResolvedValue({ sessionCount: 2, durationSeconds: 3_600, agentSessionCount: 5, agentCount: 3 }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);
    const dialog = screen.getByRole("dialog", { name: "Settings" });

    const otherRow = settings.getByText("Client").closest("li");
    await person.click(within(otherRow as HTMLElement).getByRole("button", { name: "Delete" }));

    await settings.findByText("What happens to its sessions?");
    expect(dialog).toHaveTextContent("2 sessions");
    expect(dialog).toHaveTextContent("5 agent sessions");
    // The roster identities hold the project through a restrict FK, so the
    // admin sees them before confirming rather than after a 500.
    expect(dialog).toHaveTextContent("3 roster agents move with it");
    expect(within(dialog).queryByLabelText(/type the project's name to confirm/i)).not.toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Delete Client" })).toBeEnabled());
  });

  it("gives the default project its own icon before anyone picks one", async () => {
    // Arrange
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const settings = await openSettings(person);

    // Assert: General's pair is one no other project is given unasked.
    const list = within(settings.getByTestId("project-manage-list"));
    expect(list.getByText("General").closest("li")?.querySelector(".project-icon")).toHaveAttribute("data-icon", "grid");
    expect(list.getByText("Client").closest("li")?.querySelector(".project-icon")).not.toHaveAttribute("data-icon", "grid");
  });

  it("saves the icon and color a member picks for the whole team", async () => {
    // Arrange
    const updateProject = vi.fn().mockResolvedValue({ ...webProjects[1], icon: "bolt", color: "#f5c26b" });
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      updateProject,
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);
    const row = settings.getByText("Client").closest("li");

    // Act
    await person.click(within(row as HTMLElement).getByRole("button", { name: "Change icon" }));
    const picker = within(settings.getByRole("form", { name: "Icon for Client" }));
    await person.click(picker.getByRole("button", { name: "Bolt" }));
    await person.click(picker.getByRole("button", { name: "Amber" }));
    await person.click(picker.getByRole("button", { name: "Save" }));

    // Assert: the pair goes out, and the list comes back once it is stored.
    await waitFor(() => expect(updateProject).toHaveBeenCalledWith("p2", { icon: "bolt", color: "#f5c26b" }));
    expect(await settings.findByTestId("project-manage-list")).toBeInTheDocument();
    expect(settings.queryByRole("form", { name: "Icon for Client" })).not.toBeInTheDocument();
  });

  it("keeps the icon picker open and says why when the pick cannot be saved", async () => {
    // Arrange
    const person = await signIn(clientFor({
      projects: vi.fn().mockResolvedValue({ projects: webProjects, selectedProjectId: null }),
      updateProject: vi.fn().mockRejectedValue(new ClientError("validation", "Pick an icon and a color from the lists.")),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const settings = await openSettings(person);
    const row = settings.getByText("Client").closest("li");

    // Act
    await person.click(within(row as HTMLElement).getByRole("button", { name: "Change icon" }));
    await person.click(within(settings.getByRole("form", { name: "Icon for Client" })).getByRole("button", { name: "Save" }));

    // Assert
    expect(await settings.findByText("Pick an icon and a color from the lists.")).toHaveAttribute("role", "alert");
    expect(settings.getByRole("form", { name: "Icon for Client" })).toBeInTheDocument();
  });
});

describe("the New project box", () => {
  const repositories = [
    { repoKey: "github.com/acme/clock-in", name: "clock-in", remote: "github.com/acme/clock-in", repoRoot: "C:/dev/clock-in" },
    { repoKey: "path:D:/work/shop-admin", name: "shop-admin", remote: null, repoRoot: "D:/work/shop-admin" },
    { repoKey: "github.com/acme/web-shop", name: "web-shop", remote: "github.com/acme/web-shop", repoRoot: "C:/dev/web-shop" },
  ];
  const created = { id: "p9", name: "web-shop", createdAt: "2026-08-12T12:00:00.000Z", isArchived: false, isDefault: false };

  async function openBox(client: Client) {
    const person = await signIn(client);
    await screen.findByRole("heading", { name: "Lumen Studio" });
    await person.click(screen.getByTestId("filing-change"));
    await person.click(screen.getByRole("button", { name: "New project…" }));
    return person;
  }

  it("lists the viewer's unclaimed repositories and filters them by the name typed", async () => {
    // Arrange
    const person = await openBox(clientFor({ repositoryChoices: vi.fn().mockResolvedValue({ repositories }) }));
    const list = within(await screen.findByTestId("repo-pick"));
    expect(list.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "clock-ingithub.com/acme/clock-in",
      "shop-adminD:/work/shop-admin",
      "web-shopgithub.com/acme/web-shop",
    ]);

    // Act
    await person.type(screen.getByLabelText("New project name"), "SHOP");

    // Assert
    expect(list.getAllByRole("button").map((button) => button.querySelector(".repo-pick-name")?.textContent)).toEqual(["shop-admin", "web-shop"]);
  });

  it("names the project after a picked repository and creates it with that repository in one step", async () => {
    // Arrange
    const createProject = vi.fn().mockResolvedValue(created);
    const person = await openBox(clientFor({ repositoryChoices: vi.fn().mockResolvedValue({ repositories }), createProject }));
    await person.type(screen.getByLabelText("New project name"), "web");

    // Act
    await person.click(within(await screen.findByTestId("repo-pick")).getByRole("button", { name: /web-shop/ }));
    const name = screen.getByLabelText("New project name");
    expect(name).toHaveValue("web-shop");
    expect(screen.getByTestId("repo-pick")).toHaveTextContent("Linked to web-shop");
    await person.clear(name);
    await person.type(name, "Web shop");
    await person.click(screen.getByRole("button", { name: "Create project" }));

    // Assert
    await waitFor(() => expect(createProject).toHaveBeenCalledWith("Web shop", "github.com/acme/web-shop"));
    await waitFor(() => expect(screen.queryByLabelText("New project name")).toBeNull());
  });

  it("drops a pick on request and makes a plain project", async () => {
    const createProject = vi.fn().mockResolvedValue(created);
    const person = await openBox(clientFor({ repositoryChoices: vi.fn().mockResolvedValue({ repositories }), createProject }));

    await person.click(within(await screen.findByTestId("repo-pick")).getByRole("button", { name: /clock-in/ }));
    await person.click(screen.getByRole("button", { name: "Do not link a repository" }));
    await person.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(createProject).toHaveBeenCalledWith("clock-in", undefined));
  });

  it("makes a plain project from a typed name that matches no repository", async () => {
    const createProject = vi.fn().mockResolvedValue(created);
    const person = await openBox(clientFor({ repositoryChoices: vi.fn().mockResolvedValue({ repositories }), createProject }));

    await person.type(screen.getByLabelText("New project name"), "Client work");
    expect(await screen.findByTestId("repo-pick")).toHaveTextContent("No repository has that name, so this makes a plain project.");
    await person.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(createProject).toHaveBeenCalledWith("Client work", undefined));
  });

  it.each([
    ["has no unclaimed repositories", vi.fn().mockResolvedValue({ repositories: [] })],
    ["cannot list repositories", vi.fn().mockRejectedValue(new ClientError("unknown", "Not found."))],
  ])("is the plain name box when the API %s", async (_case, repositoryChoices) => {
    const createProject = vi.fn().mockResolvedValue(created);
    const person = await openBox(clientFor({ repositoryChoices, createProject }));

    await waitFor(() => expect(repositoryChoices).toHaveBeenCalled());
    expect(screen.queryByTestId("repo-pick")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await person.type(screen.getByLabelText("New project name"), "Admin");
    await person.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(createProject).toHaveBeenCalledWith("Admin", undefined));
  });
});

describe("the work chart", () => {
  /// The server's token bars over three hours, the same hours the workspace's
  /// lines run over. Every total is deliberately not in + out, and no project's
  /// bars add up to the period's, so a client that summed anything itself
  /// would draw different bars than these.
  const hours = ["2026-08-06T13:00:00.000Z", "2026-08-06T14:00:00.000Z", "2026-08-06T15:00:00.000Z"];
  const bars = (figures: readonly ([number, number, number] | null)[]) =>
    figures.map((figure, index) => ({
      start: hours[index]!,
      tokensIn: figure?.[0] ?? null,
      tokensOut: figure?.[1] ?? null,
      tokens: figure?.[2] ?? null,
    }));
  const tokenChart = {
    bucketSeconds: 3_600,
    buckets: bars([[100, 50, 999], null, [10, 10, 3_000]]),
    projects: [
      { project: { id: "p1", name: "General" }, tokens: 777, buckets: bars([[7, 7, 700], null, [1, 1, 77]]) },
      { project: { id: "p2", name: "Ledger" }, tokens: 0, buckets: bars([null, null, null]) },
    ],
  };
  const withTokens = () => vi.fn().mockResolvedValue({ ...agentShiftsResponse, tokenChart });

  const lineSeries = (chart: HTMLElement): (string | null)[] =>
    [...chart.querySelectorAll("path[data-series]")].map((line) => line.getAttribute("data-series"));
  const drawnBars = (chart: HTMLElement): number[] =>
    [...chart.querySelectorAll("g[data-bar]")].map((bar) => Number(bar.getAttribute("data-tokens")));
  const heightOf = (element: Element | null): number => Number(element?.getAttribute("height"));

  /// Opens the page and waits for the lines and, when the agents' read has
  /// token bars, for the bars too.
  const openChart = async (options: { agentShifts?: ReturnType<typeof vi.fn>; workspace?: unknown; expectBars?: boolean } = {}) => {
    const person = await signIn(clientFor({
      agentShifts: options.agentShifts ?? withTokens(),
      ...(options.workspace === undefined ? {} : { workspace: vi.fn().mockResolvedValue(options.workspace) }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const stats = await openAllStats(person);
    const chart = await within(await stats.findByRole("region", { name: "Over time" })).findByTestId("work-chart");
    if (options.expectBars !== false) await waitFor(() => expect(chart.querySelector("g[data-bar]")).not.toBeNull());
    const legend = within(within(chart).getByRole("group", { name: "What the chart shows" }));
    return { person, stats, chart, legend };
  };

  it("draws the lines and the token bars on one chart", async () => {
    // Act
    const { stats, chart } = await openChart();

    // Assert: one chart, one time axis, everything in the one drawing.
    expect(stats.getAllByTestId("work-chart")).toHaveLength(1);
    const drawing = chart.querySelector("svg")!;
    expect(lineSeries(drawing as unknown as HTMLElement)).toEqual(["agent", "active"]);
    expect(drawnBars(drawing as unknown as HTMLElement)).toEqual([999, 3_000]);
    expect(stats.queryByTestId("token-chart")).not.toBeInTheDocument();
    expect(stats.queryByTestId("hourly-graph")).not.toBeInTheDocument();
    expect(chart).toHaveTextContent("Bars are tokens, in at the foot and out on top");
  });

  it("splits each bar into tokens in at the foot and out above, topped at the server's total", async () => {
    // Act
    const { chart } = await openChart();

    // Assert
    const [small, large] = [...chart.querySelectorAll("g[data-bar]")];
    const halves = (bar: Element | undefined) => ({
      input: bar!.querySelector("rect.token-bar.is-in")!,
      output: bar!.querySelector("rect.token-bar.is-out")!,
    });
    const [first, second] = [halves(small), halves(large)];
    const totalHeight = (bar: ReturnType<typeof halves>) => heightOf(bar.input) + heightOf(bar.output);
    // In sits on the baseline and out stands on it, so the halves are one column.
    expect(Number(first.output.getAttribute("y")) + heightOf(first.output)).toBeCloseTo(Number(first.input.getAttribute("y")), 6);
    expect(Number(first.input.getAttribute("y")) + heightOf(first.input))
      .toBeCloseTo(Number(second.input.getAttribute("y")) + heightOf(second.input), 6);
    // The column is as tall as the server's total (999 of 3,000), never in plus out (150 of 20).
    expect(totalHeight(first) / totalHeight(second)).toBeCloseTo(999 / 3_000, 4);
    // And in is its own share of that total.
    expect(heightOf(first.input) / totalHeight(first)).toBeCloseTo(100 / 999, 4);
    expect(Number(second.output.getAttribute("y"))).toBeLessThan(Number(first.output.getAttribute("y")));
  });

  it("offers a key for each series, all on, with tokens on by default", async () => {
    // Act
    const { legend } = await openChart();

    // Assert
    const keys = legend.getAllByRole("button");
    expect(keys.map((key) => key.textContent)).toEqual(["Active time", "Agent time", "Tokens"]);
    expect(keys.every((key) => key.getAttribute("aria-pressed") === "true")).toBe(true);
    expect(keys.every((key) => !(key as HTMLButtonElement).disabled)).toBe(true);
  });

  it.each([
    { key: "Tokens", lines: ["agent", "active"], bars: [] as number[], name: "Active time, Agent time over time" },
    { key: "Active time", lines: ["agent"], bars: [999, 3_000], name: "Agent time, Tokens over time" },
    { key: "Agent time", lines: ["active"], bars: [999, 3_000], name: "Active time, Tokens over time" },
  ])("hides $key from the drawing when its key is turned off", async ({ key, lines, bars: expectedBars, name }) => {
    // Arrange
    const { person, chart, legend } = await openChart();

    // Act
    await person.click(legend.getByRole("button", { name: key }));

    // Assert
    expect(legend.getByRole("button", { name: key })).toHaveAttribute("aria-pressed", "false");
    expect(lineSeries(chart)).toEqual(lines);
    expect(drawnBars(chart)).toEqual(expectedBars);
    expect(within(chart).getByRole("img", { name })).toBeInTheDocument();
  });

  it("never lets the last series be turned off, and frees it again once another is on", async () => {
    // Arrange
    const { person, chart, legend } = await openChart();
    await person.click(legend.getByRole("button", { name: "Tokens" }));
    await person.click(legend.getByRole("button", { name: "Active time" }));
    const agentKey = legend.getByRole("button", { name: "Agent time" });

    // Act
    await person.click(agentKey);

    // Assert: agent time is all that is left, and it stays.
    expect(agentKey).toBeDisabled();
    expect(agentKey).toHaveAttribute("aria-pressed", "true");
    expect(lineSeries(chart)).toEqual(["agent"]);

    // Act
    await person.click(legend.getByRole("button", { name: "Tokens" }));

    // Assert
    expect(agentKey).toBeEnabled();
    expect(drawnBars(chart)).toEqual([999, 3_000]);
  });

  it("offers no Tokens key, and draws no bar, until the server sends token bars", async () => {
    // Act
    const { chart, legend } = await openChart({ agentShifts: vi.fn().mockResolvedValue(agentShiftsResponse), expectBars: false });

    // Assert
    expect(legend.getAllByRole("button").map((key) => key.textContent)).toEqual(["Active time", "Agent time"]);
    expect(chart.querySelector("g[data-bar]")).toBeNull();
  });

  it("draws the bars alone, with their key held on, when the range has no hourly lines", async () => {
    // Act
    const { chart, legend } = await openChart({ workspace: { ...workspaceReport, hourly: [] } });

    // Assert
    const [only, ...rest] = legend.getAllByRole("button");
    expect(only).toHaveTextContent("Tokens");
    expect(rest).toEqual([]);
    expect(only).toBeDisabled();
    expect(lineSeries(chart)).toEqual([]);
    expect(drawnBars(chart)).toEqual([999, 3_000]);
  });
});

describe("the dashboard's filter", () => {
  /// Calendar days as the filter writes them, and the instants they mean on the viewer's own clock.
  const days = { from: "2026-08-03", to: "2026-08-05" };
  const midnight = (day: string, afterDays = 0): string => {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(year!, month! - 1, date! + afterDays).toISOString();
  };
  const customBounds = { fromAt: midnight(days.from), toExclusiveAt: midnight(days.to, 1) };

  const setDays = (stats: ReturnType<typeof within>, from: string, to: string) => {
    fireEvent.change(stats.getByLabelText("From"), { target: { value: from } });
    fireEvent.change(stats.getByLabelText("To"), { target: { value: to } });
  };
  const boundsOf = (call: readonly unknown[] | undefined) => {
    const query = queryOf(call);
    return { fromAt: query.get("fromAt"), toExclusiveAt: query.get("toExclusiveAt") };
  };
  const pickProject = async (person: Person, stats: ReturnType<typeof within>, name: RegExp) => {
    await person.click(stats.getByRole("button", { name: /^Project: / }));
    await person.click(within(stats.getByRole("radiogroup", { name: "Project" })).getByRole("radio", { name }));
  };
  const twoProjects = () => vi.fn().mockResolvedValue({ projects: pickableProjects, selectedProjectId: null });

  it.each([
    ["one project", [pickableProjects[0]!], false],
    ["two projects", pickableProjects, true],
  ])("draws the project filter only when the workspace has two or more projects: %s", async (_name, listed, isShown) => {
    // Arrange
    const person = await signIn(clientFor({ projects: vi.fn().mockResolvedValue({ projects: listed, selectedProjectId: null }) }));

    // Act
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Assert: the range is always there, the project picker only with a choice to make.
    expect(stats.getByRole("group", { name: "Date range" })).toBeInTheDocument();
    expect(stats.queryByRole("button", { name: /^Project: / }) !== null).toBe(isShown);
  });

  it.each([
    ["saved in the preferences", "p1", false],
    ["picked on the home screen", "all", true],
  ])("keeps the home screen on a project the one-project workspace has while All stats reads All projects: %s", async (_name, savedScope, isPickedOnHome) => {
    // Arrange: one project, so the filter on the All stats page is not drawn.
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const meStats = vi.fn().mockResolvedValue(memberStats);
    const agentShifts = vi.fn().mockResolvedValue(agentShiftsResponse);
    const liveAgentSessions = vi.fn().mockResolvedValue({ people: [] });
    const updatePreferences = vi.fn().mockResolvedValue({ scope: "all", range: "30d" });
    const person = await signIn(clientFor({
      preferences: vi.fn().mockResolvedValue({ scope: savedScope, range: "30d" }),
      updatePreferences,
      workspace,
      meStats,
      agentShifts,
      liveAgentSessions,
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    if (isPickedOnHome) {
      await person.click(screen.getByTestId("filing-change"));
      await person.click(within(screen.getByTestId("project-picker")).getByRole("radio", { name: /General/ }));
    }
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Assert: the home screen stays on the project it was given or picked.
    await waitFor(() => expect(screen.getByTestId("filing-where")).toHaveTextContent("General"));
    const todayReads = meStats.mock.calls.filter((call) => !queryOf(call).has("userId"));
    expect(queryOf(todayReads.at(-1)).get("scope")).toBe("p1");
    // Assert: the page reads everything, and its filter has no choice to show.
    for (const read of [workspace, agentShifts, liveAgentSessions]) {
      await waitFor(() => expect(read).toHaveBeenCalled());
      expect(read.mock.calls.map((call) => queryOf(call).has("scope"))).not.toContain(true);
    }
    expect(stats.queryByRole("button", { name: /^Project: / })).not.toBeInTheDocument();
    expect(updatePreferences.mock.calls.map(([preferences]) => (preferences as { scope: string }).scope)).not.toContain("all");
  });

  it.each([
    ["the project list fails to load", () => vi.fn().mockRejectedValue(new ClientError("transient", "The project list is taking a break."))],
    ["the workspace lists no project yet", () => vi.fn().mockResolvedValue({ projects: [], selectedProjectId: null })],
  ])("keeps the saved project when %s, instead of saving All projects over it", async (_name, projectsRead) => {
    // Arrange: a project saved on another device, and a list that cannot confirm it.
    const meStats = vi.fn().mockResolvedValue(memberStats);
    const updatePreferences = vi.fn().mockResolvedValue({ scope: "p2", range: "30d" });
    await signIn(clientFor({
      projects: projectsRead(),
      preferences: vi.fn().mockResolvedValue({ scope: "p2", range: "30d" }),
      updatePreferences,
      meStats,
    }));

    // Act
    await screen.findByRole("heading", { name: "Lumen Studio" });
    await waitFor(() => expect(meStats).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Assert: the day is read for the saved project and nothing was saved over it.
    expect(queryOf(meStats.mock.calls.at(-1)).get("scope")).toBe("p2");
    expect(updatePreferences).not.toHaveBeenCalled();
  });

  it("sends custom days as local midnights to every read, and never saves them as a preference", async () => {
    // Arrange: a person picked and the history open, so every read is in play.
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const report = vi.fn().mockResolvedValue({ rows: [], totalDurationSeconds: 0, filters: {}, pagination: { page: 1, pageSize: 25, totalRows: 0, totalPages: 0 } });
    const updatePreferences = vi.fn().mockResolvedValue({ scope: "all", range: "30d" });
    const person = await signIn(clientFor({ workspace, meStats, agentShifts, report, updatePreferences }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");
    await person.click(stats.getByText(/Recent sessions/));

    // Act
    await person.click(stats.getByRole("button", { name: "Custom" }));
    setDays(stats, days.from, days.to);

    // Assert: the same two instants, on all four reads, Sam kept on the person's.
    await waitFor(() => expect(boundsOf(workspace.mock.calls.at(-1))).toEqual(customBounds));
    await waitFor(() => expect(boundsOf(agentShifts.mock.calls.at(-1))).toEqual(customBounds));
    await waitFor(() => expect(boundsOf(report.mock.calls.at(-1))).toEqual(customBounds));
    const personReads = meStats.mock.calls.filter((call) => queryOf(call).has("userId"));
    await waitFor(() => expect(boundsOf(meStats.mock.calls.filter((call) => queryOf(call).has("userId")).at(-1))).toEqual(customBounds));
    expect(queryOf(personReads.at(-1)).get("userId")).toBe("u1");
    expect(queryOf(agentShifts.mock.calls.at(-1)).get("userId")).toBe("u1");
    expect(stats.getByText(/^Custom · /)).toBeInTheDocument();
    // The preferences contract has a preset range and nothing else to hold these days.
    expect(updatePreferences.mock.calls.filter(([preferences]) => preferences.range !== "30d")).toEqual([]);
  });

  it("goes back to a preset's own bounds from Custom", async () => {
    // Arrange
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ workspace }));
    const stats = await openAllStats(person);
    await person.click(await stats.findByRole("button", { name: "Custom" }));
    setDays(stats, days.from, days.to);
    await waitFor(() => expect(boundsOf(workspace.mock.calls.at(-1))).toEqual(customBounds));

    // Act
    await person.click(stats.getByRole("button", { name: "7d" }));

    // Assert
    const week = boundsOf([rangeQuery("7d")]);
    await waitFor(() => expect(boundsOf(workspace.mock.calls.at(-1))).toEqual(week));
    expect(stats.queryByLabelText("From")).not.toBeInTheDocument();
    expect(stats.getByText(/^Last 7 days · /)).toBeInTheDocument();
  });

  it("opens Custom on the last week when no project is picked", async () => {
    // Arrange
    const person = await signIn(clientFor());
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await person.click(stats.getByRole("button", { name: "Custom" }));

    // Assert
    const today = new Date();
    expect(stats.getByLabelText("From")).toHaveValue(localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)));
    expect(stats.getByLabelText("To")).toHaveValue(localDay(today));
    expect(stats.queryByRole("button", { name: "Project lifetime" })).not.toBeInTheDocument();
  });

  it("offers every project with its icon, and the one picked narrows every read to it", async () => {
    // Arrange: the page's one project scope, so the main screen's picker follows it.
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const liveAgentSessions = vi.fn().mockResolvedValue({ people: [] });
    const report = vi.fn().mockResolvedValue({ rows: [], totalDurationSeconds: 0, filters: {}, pagination: { page: 1, pageSize: 25, totalRows: 0, totalPages: 0 } });
    const person = await signIn(clientFor({ projects: twoProjects(), workspace, meStats, agentShifts, liveAgentSessions, report }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");
    await person.click(stats.getByText(/Recent sessions/));
    expect(stats.getByRole("button", { name: "Project: All projects" })).toBeInTheDocument();

    // Act
    await person.click(stats.getByRole("button", { name: /^Project: / }));
    const choices = within(stats.getByRole("radiogroup", { name: "Project" })).getAllByRole("radio");
    await person.click(choices.find((choice) => choice.textContent === "Client")!);

    // Assert
    expect(choices.map((choice) => choice.textContent)).toEqual(["All projects", "General", "Client"]);
    expect(choices.slice(1).every((choice) => choice.querySelector(".project-icon") !== null)).toBe(true);
    expect(choices[0]).toHaveAttribute("aria-checked", "true");
    expect(stats.getByRole("button", { name: "Project: Client" })).toBeInTheDocument();
    const scoped = (mock: ReturnType<typeof vi.fn>) => queryOf(mock.mock.calls.at(-1)).get("scope");
    await waitFor(() => expect(scoped(workspace)).toBe("p2"));
    await waitFor(() => expect(scoped(agentShifts)).toBe("p2"));
    await waitFor(() => expect(scoped(report)).toBe("p2"));
    await waitFor(() => expect(scoped(liveAgentSessions)).toBe("p2"));
    await waitFor(() => expect(queryOf(meStats.mock.calls.filter((call) => queryOf(call).has("userId")).at(-1)).get("scope")).toBe("p2"));
    // The same state the main screen's picker sets.
    expect(screen.getByTestId("filing-where")).toHaveTextContent("Client");

    // Act: and back to everything.
    await person.click(stats.getByRole("button", { name: /^Project: / }));
    await person.click(within(stats.getByRole("radiogroup", { name: "Project" })).getByRole("radio", { name: "All projects" }));

    // Assert
    await waitFor(() => expect(queryOf(workspace.mock.calls.at(-1)).has("scope")).toBe(false));
    expect(stats.getByRole("button", { name: "Project: All projects" })).toBeInTheDocument();
  });

  it("opens Custom on the picked project's lifetime, and offers it again when the days move", async () => {
    // Arrange: Client was created 2026-08-11, so its lifetime runs from that day to today.
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ projects: twoProjects(), workspace }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickProject(person, stats, /^Client$/);
    const firstDay = localDay(new Date(pickableProjects[1]!.createdAt));
    const today = localDay(new Date());

    // Act
    await person.click(stats.getByRole("button", { name: "Custom" }));

    // Assert
    expect(stats.getByLabelText("From")).toHaveValue(firstDay);
    expect(stats.getByLabelText("To")).toHaveValue(today);
    const lifetime = stats.getByRole("button", { name: "Project lifetime" });
    expect(lifetime).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(boundsOf(workspace.mock.calls.at(-1))).toEqual({ fromAt: midnight(firstDay), toExclusiveAt: midnight(today, 1) }));
    expect(queryOf(workspace.mock.calls.at(-1)).get("scope")).toBe("p2");

    // Act: the days move off the lifetime.
    fireEvent.change(stats.getByLabelText("From"), { target: { value: today } });

    // Assert
    expect(lifetime).toHaveAttribute("aria-pressed", "false");

    // Act
    await person.click(lifetime);

    // Assert
    expect(stats.getByLabelText("From")).toHaveValue(firstDay);
    expect(lifetime).toHaveAttribute("aria-pressed", "true");
  });

  it("cuts a lifetime longer than the reports read to the project's last 366 days, and says so", async () => {
    // Arrange: Client began 2026-08-11, over a year before this day; the reports read at most 367 days.
    vi.setSystemTime(new Date(2027, 8, 1, 15));
    try {
      const workspace = vi.fn().mockResolvedValue(workspaceReport);
      const person = await signIn(clientFor({ projects: twoProjects(), workspace }));
      const stats = await openAllStats(person);
      await stats.findByLabelText("Totals");
      await pickProject(person, stats, /^Client$/);

      // Act
      await person.click(stats.getByRole("button", { name: "Custom" }));

      // Assert
      expect(stats.getByLabelText("From")).toHaveValue("2026-09-01");
      expect(stats.getByLabelText("To")).toHaveValue("2027-09-01");
      await waitFor(() => expect(boundsOf(workspace.mock.calls.at(-1))).toEqual({ fromAt: midnight("2026-09-01"), toExclusiveAt: midnight("2027-09-01", 1) }));
      expect(stats.getByText(/^Project's last 366 days · /)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the days alone when Custom was already open before a project is picked", async () => {
    // Arrange
    const workspace = vi.fn().mockResolvedValue(workspaceReport);
    const person = await signIn(clientFor({ projects: twoProjects(), workspace }));
    const stats = await openAllStats(person);
    await person.click(await stats.findByRole("button", { name: "Custom" }));
    setDays(stats, days.from, days.to);

    // Act
    await pickProject(person, stats, /^Client$/);

    // Assert: only a preset moving to Custom opens on the lifetime; the days the viewer chose stay.
    expect(stats.getByLabelText("From")).toHaveValue(days.from);
    await waitFor(() => expect(queryOf(workspace.mock.calls.at(-1)).get("scope")).toBe("p2"));
    expect(boundsOf(workspace.mock.calls.at(-1))).toEqual(customBounds);
  });
});

describe("the agents' cards on the one page", () => {
  it("shows a dash, never a zero, for tokens an older API does not send", async () => {
    // Arrange
    const person = await signIn(clientFor());

    // Act
    const stats = await openAllStats(person);
    await stats.findAllByTestId("shift-group");

    // Assert
    expect(totalFigure(stats, "Tokens")).toHaveTextContent(/^-$/);
    expect(within(stats.getByLabelText("Totals")).getByText("not reported")).toBeInTheDocument();
  });

  it("never draws one person's tokens under another's name while theirs are on the way", async () => {
    // Arrange: Sam's read stays pending until released.
    let releaseSam = (_shifts: unknown): void => {};
    const agentShifts = vi.fn().mockImplementation((query = "") =>
      queryOf([query]).has("userId")
        ? new Promise((resolve) => { releaseSam = resolve; })
        : Promise.resolve({ ...agentShiftsResponse, tokenTotals: { tokensIn: 900_000, tokensOut: 300_000, tokens: 1_200_000 } }));
    const person = await signIn(clientFor({ agentShifts, meStats: vi.fn().mockImplementation(meStatsPerPerson) }));
    const stats = await openAllStats(person);
    await waitFor(() => expect(totalFigure(stats, "Tokens")).toHaveTextContent("1.2M"));

    // Act
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");

    // Assert: loading, not the team's figure, and no repos of the team's either.
    expect(totalFigure(stats, "Tokens", "Sam")).toHaveTextContent("…");
    expect(stats.queryByTestId("shift-group")).not.toBeInTheDocument();
    await act(async () => releaseSam(samAgentShifts));
    await waitFor(() => expect(totalFigure(stats, "Tokens", "Sam")).toHaveTextContent("42k"));
  });

  it("maps every shift under its codebase, heaviest first", async () => {
    // Arrange
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const stats = await openAllStats(person);
    const groups = await stats.findAllByTestId("shift-group");

    // Assert
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveTextContent("siqshift");
    expect(groups[0]).toHaveTextContent("50% held");
    // The label-less group's commits are all pending: it says nothing rather
    // than "pending", because a rate with no decided commits is not a fact.
    // And its cause is named: these shifts worked a run worktree whose
    // repository nothing identified, not a capture that saw nothing at all.
    expect(groups[1]).toHaveTextContent("Run worktree, codebase not identified");
    expect(groups[1]).not.toHaveTextContent("No codebase recorded");
    expect(groups[1]!.textContent).not.toMatch(/held|pending/);
  });

  it("names each codebase-less cause, so a capture gap never reads like a run worktree", async () => {
    // Two codebase-less groups are siblings with no repo to key on, so React
    // sees one identity unless the cause distinguishes them, and a viewer's
    // open drawer follows the wrong group home across a refetch.
    const consoleError = vi.spyOn(console, "error");
    const person = await signIn(clientFor({
      agentShifts: vi.fn().mockResolvedValue({
        ...agentShiftsResponse,
        groups: [
          { ...agentShiftsResponse.groups[1], groupKey: "null:no-working-directory", nullCause: "no-working-directory" },
          // An API that names no cause keeps the original wording.
          { ...agentShiftsResponse.groups[1], groupKey: "null:none", nullCause: undefined },
        ],
      }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);

    const groups = await stats.findAllByTestId("shift-group");
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveTextContent("No working directory recorded");
    expect(groups[1]).toHaveTextContent("No codebase recorded");
    expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/same key/);
    consoleError.mockRestore();
  });

  it("emits the repo row the layout suite styles, six cells to a row", async () => {
    // tests/browser/harness.ts hand-writes this markup to measure it in a real
    // browser, because jsdom has no layout engine. That only holds while the
    // app really does emit these classes, so this is the pin between the two.
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const heads = (await stats.findAllByTestId("shift-group"))
      .map((group) => group.querySelector(".shift-group-head"));

    for (const head of heads) {
      expect(head).not.toBeNull();
      expect(head!).toHaveClass("tv-row");
      expect(head!.children).toHaveLength(6);
      // The drawer's own contract, and the reason the count above must stay
      // six: the head is the `summary` and it is the `details`' first child.
      // jsdom only treats the first `summary` as the toggle, so a wrapper
      // would silently disable opening in tests while still working in
      // Chromium, and a seventh cell would wrap the six-track grid.
      expect(head!.tagName).toBe("SUMMARY");
      expect(head!.parentElement!.tagName).toBe("DETAILS");
      expect(head!.parentElement!.firstElementChild).toBe(head);
    }
  });

  it("draws the board from the workspace report alone, two measures and no shift counts", async () => {
    // Arrange: the agents' read lists its own people, with shift counts, which
    // the page no longer draws as a second board.
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const stats = await openAllStats(person);
    await stats.findAllByTestId("shift-group");
    const board = within(stats.getByRole("table", { name: "People" }));

    // Assert: one board, ranked by the workspace's measures.
    expect(stats.getAllByRole("table", { name: "People" })).toHaveLength(1);
    expect(board.getAllByRole("columnheader").map((head) => head.textContent)).toEqual(["Person", "Active time", "Agent time"]);
    const rows = board.getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("Sam"), expect.stringContaining("Alex")]);
    expect(stats.getByRole("table", { name: "People" })).not.toHaveTextContent(/shift/i);
  });

  it("draws a share bar under each figure on the board, the longest of each column at 100%", async () => {
    // Arrange
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Assert: Sam 2h 14m and 3h 00m, Alex 1h 00m and nothing; each bar is read against its own column.
    const rows = within(stats.getByRole("table", { name: "People" })).getAllByRole("row").slice(1);
    const shares = rows.map((row) => [...row.querySelectorAll<HTMLElement>("td .tv-cell-bar")].map((bar) => bar.style.getPropertyValue("--share")));
    expect(shares).toEqual([["100%", "100%"], ["45%", "0%"]]);
    expect(rows.every((row) => [...row.querySelectorAll(".tv-cell-bar")].every((bar) => bar.getAttribute("aria-hidden") === "true"))).toBe(true);
  });

  it("draws a mark before every app row: the runtime's for the agent and the app's own", async () => {
    // Arrange
    const person = await signIn(clientFor());
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");

    // Act
    await pickPerson(person, stats, "Alex");
    const apps = within(await stats.findByRole("region", { name: "Apps" }));

    // Assert: the mark is the row's first cell, ahead of the name.
    const rows = apps.getAllByRole("listitem");
    expect(rows.map((row) => row.querySelector(".meter-name")?.textContent)).toEqual(["Claude Code", "VS Code"]);
    for (const row of rows) {
      expect(row.firstElementChild).toHaveClass(row.querySelector(".agent-mark") === null ? "app-mark" : "agent-mark");
    }
    expect(rows[0]!.querySelector('[data-testid="agent-mark-claude_code"]')).not.toBeNull();
    // A browser has no OS icon to read, so an app wears its initial.
    expect(rows[1]!.firstElementChild).toHaveClass("app-letter");
    expect(rows[1]!.firstElementChild).toHaveTextContent("V");
  });

  it("shows who is running an agent right now as tiles grouped by person and runtime", async () => {
    // Arrange
    const person = await signIn(clientFor({
      liveAgentSessions: vi.fn().mockResolvedValue({
        people: [
          {
            owner: { id: "u2", name: "Alex" },
            sessions: [
              runningSession({ id: 1, source: "claude_code", repo: "code-goblins", model: "claude-opus-5-5", ago: 12 * 60 + 5, state: "working" }),
              runningSession({ id: 2, source: "pi", repo: null, model: "deepseek-v4-pro", ago: 3 * 3_600 + 5 * 60 + 10, state: "waiting", project: { id: "00000000-0000-4000-8000-000000000010", name: "client-work" } }),
            ],
          },
          {
            owner: { id: "u1", name: "Sam" },
            sessions: [
              runningSession({ id: 3, source: "codex", repo: "SIQshift", model: "gpt-5.6-sol", ago: 90, state: "working" }),
              runningSession({ id: 4, source: "codex", repo: null, model: null, ago: 12 * 60 + 5, state: null }),
              runningSession({ id: 5, source: "pi_signed", repo: null, model: null, ago: 5 * 60, state: null }),
            ],
          },
        ],
      }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const stats = await openAllStats(person);
    const live = await stats.findByTestId("live-sessions");

    // Assert: two people, so each is a head with their own runtimes under it.
    expect([...live.querySelectorAll(".live-person-name")].map((name) => name.textContent)).toEqual(["Alex", "Sam"]);
    const [alex, sam] = [...live.querySelectorAll<HTMLElement>(".live-person")];
    expect(within(alex!).getAllByRole("heading", { level: 5 }).map((head) => head.textContent)).toEqual(["Claude Code 1", "Pi 1"]);
    expect(within(sam!).getAllByRole("heading", { level: 5 }).map((head) => head.textContent)).toEqual(["Codex 2", "Pi signed 1"]);
    // Assert: each tile, longest-running first within its runtime. The codebase
    // falls back to the project, then to "No codebase", and a state the desktop
    // could not say draws nothing.
    expect(tilesOf(alex!)).toEqual([
      ["Code Goblins", "Claude Opus 5.5", "Running 12m", "Working"],
      ["Client Work", "Deepseek V4 Pro", "Running 3h 05m", "Waiting"],
    ]);
    expect(tilesOf(sam!)).toEqual([
      ["No codebase", null, "Running 12m", null],
      ["SIQshift", "GPT 5.6 Sol", "Running 1m", "Working"],
      ["No codebase", null, "Running 5m", null],
    ]);
    // Assert: working pulses and waiting does not, and the server's sentence is not drawn.
    expect(live.querySelectorAll(".live-tile-state .live-pulse")).toHaveLength(2);
    expect(live.querySelectorAll(".live-tile-state .live-dot")).toHaveLength(1);
    expect(live).not.toHaveTextContent("A sentence the card no longer draws");
    expect(live.textContent).not.toMatch(/[()[\]]/);
    expect(within(stats.getByRole("region", { name: /Live now/ })).getByText("5 running")).toBeInTheDocument();
    // One avatar per person, not per session: their initial where they have no picture.
    const avatars = [...live.querySelectorAll(".live-person-head")].map((entry) => [entry.querySelectorAll(".member-avatar").length, entry.querySelector(".member-avatar")?.textContent]);
    expect(avatars).toEqual([[1, "A"], [1, "S"]]);
  });

  it("narrows the live view to whoever is picked, with an honest empty state", async () => {
    // Arrange
    const liveAgentSessions = vi.fn().mockResolvedValue({
      people: [
        {
          owner: { id: "u2", name: "Alex" },
          sessions: [
            runningSession({ id: 4, source: "claude_code", repo: "siqshift", model: "claude-sonnet-5-5-20261001", ago: 12 * 60 + 5, state: "working" }),
          ],
        },
      ],
    });
    const person = await signIn(clientFor({ liveAgentSessions }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const stats = await openAllStats(person);
    await stats.findByTestId("live-sessions");
    const readsBefore = liveAgentSessions.mock.calls.length;

    // Act: Sam has no live session, so picking him reads as "nobody", never as
    // Alex's rows filed under the wrong name.
    await pickPerson(person, stats, "Sam");

    // Assert
    expect(await stats.findByTestId("live-sessions-empty")).toHaveTextContent("No agent is running right now.");
    // The read is for everyone and narrowed on the page, so picking never costs a second one.
    expect(liveAgentSessions.mock.calls.length).toBe(readsBefore);

    // Act
    await pickPerson(person, stats, "Alex");

    // Assert: one person on the page, so there is no person head, only the runtime's.
    const live = await stats.findByTestId("live-sessions");
    expect(live.querySelector(".live-person")).toBeNull();
    expect(within(live).getByRole("heading", { name: "Claude Code 1" })).toBeInTheDocument();
    expect(tilesOf(live)).toEqual([["Siqshift", "Claude Sonnet 5.5", "Running 12m", "Working"]]);
  });

  it("says the live read failed rather than that nobody is running anything", async () => {
    // Arrange
    const person = await signIn(clientFor({
      liveAgentSessions: vi.fn().mockRejectedValue(new ClientError("transient", "The server is unavailable. Try again shortly.")),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const stats = await openAllStats(person);

    // Assert
    expect(await stats.findByText("Could not tell who is running an agent right now.")).toBeInTheDocument();
    expect(stats.queryByTestId("live-sessions-empty")).not.toBeInTheDocument();
  });

  it("keeps the way out of a person even when the agents' read for them fails", async () => {
    // Arrange
    const agentShifts = vi.fn()
      .mockResolvedValueOnce(agentShiftsResponse)
      .mockRejectedValue(new Error("nope"));
    const person = await signIn(clientFor({ agentShifts }));
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const stats = await openAllStats(person);
    await stats.findAllByTestId("shift-group");

    // Act
    await pickPerson(person, stats, "Sam");

    // Assert: the failure is reported, but "Everyone" outlives it: without it a
    // deterministically failing read would strand the page on one person with
    // no control to clear the pick that is causing the failure.
    expect(await stats.findByRole("alert")).toHaveTextContent("Could not load the agents for this range.");
    expect(stats.getByRole("button", { name: "Everyone" })).toBeInTheDocument();
    expect(totalFigure(stats, "Tokens", "Sam")).toHaveTextContent(/^-$/);
  });

  it("keeps each codebase's shifts in a drawer that starts closed", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const group = (await stats.findAllByTestId("shift-group"))[0]!;

    // Never a visibility assertion here: jsdom has no rule hiding a closed
    // `details`, so the rows are in the document either way. The browser
    // suite is where the hiding itself is checked.
    expect(group).not.toHaveAttribute("open");
    // The head carries the count, so a closed drawer still says how much is
    // inside it.
    expect(group).toHaveTextContent("2 shifts");

    await person.click(group.querySelector("summary")!);

    expect(group).toHaveAttribute("open");
  });

  it("gives each codebase a board row: its rank, a mark, the name, its tokens and its agent time", async () => {
    // Arrange
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });
    const stats = await openAllStats(person);

    // Act
    const groups = await stats.findAllByTestId("shift-group");

    // Assert: the head reads on the People board's columns, so the two cards
    // scan alike. An API that sends no tokens gets a dash, never a zero.
    const cells = groups.map((group) => [...group.querySelector("summary.shift-group-head")?.children ?? []].map((cell) => cell.textContent));
    expect(cells).toEqual([
      ["1", "S", "siqshift50% held · 2 shifts", "-", "1h 30m", ""],
      ["2", "?", "Run worktree, codebase not identified1 shift", "-", "30m", ""],
    ]);
  });

  it("ranks the codebases and the agents by tokens when the server sends them, in short form", async () => {
    // Arrange: the label-less group burned the most, and still comes last.
    const ledger = { groupKey: "ledger", repo: "ledger", agentSeconds: 600, shiftCount: 1, heldRate: null, tokens: 900_000 };
    const person = await signIn(clientFor({
      agentShifts: vi.fn().mockResolvedValue({
        ...agentShiftsResponse,
        tokenTotals: { tokensIn: 900_000, tokensOut: 300_000, tokens: 1_200_000 },
        groups: [
          { ...agentShiftsResponse.groups[0]!, tokens: 50_000 },
          { ...agentShiftsResponse.groups[1]!, tokens: 2_000_000 },
          ledger,
        ],
        runtimes: [
          { source: "claude_code", agentSeconds: 5_400, shiftCount: 2, tokens: 300_000 },
          { source: "pi", agentSeconds: 1_800, shiftCount: 1, tokens: 950 },
        ],
      }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    // Act
    const stats = await openAllStats(person);
    await stats.findAllByTestId("shift-group");

    // Assert
    expect(totalFigure(stats, "Tokens")).toHaveTextContent(/^1.2M$/);
    expect(within(stats.getByLabelText("Totals")).getByText("900k in · 300k out")).toBeInTheDocument();
    const repos = stats.getAllByTestId("shift-group").map((group) => group.querySelector(".tv-name > span")?.textContent);
    expect(repos).toEqual(["ledger", "siqshift", "Run worktree, codebase not identified"]);
    expect(stats.getAllByTestId("shift-group")[0]!.querySelector(".tv-num")).toHaveAttribute("title", "900,000 tokens");
    const agents = within(stats.getByRole("region", { name: "Agents" })).getAllByRole("listitem");
    expect(agents.map((row) => row.textContent)).toEqual(["Claude Code2 shifts300k1h 30m", "Pi1 shift95030m"]);
  });

  it("gives each shift its own line: when, who, what model, what commits", async () => {
    const person = await signIn(clientFor());
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const group = (await stats.findAllByTestId("shift-group"))[0]!;
    // The rows are not in the response that drew the head: opening the drawer
    // is what asks for them.
    await person.click(group.querySelector("summary")!);

    await waitFor(() => expect(within(group).getAllByRole("listitem")).toHaveLength(2));
    const rows = within(group).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Claude Code");
    expect(rows[0]).toHaveTextContent("Alex");
    expect(rows[0]).toHaveTextContent("claude-opus-5");
    expect(rows[0]).toHaveTextContent("2 commits");
    // A shift that named no model says nothing - absence is absence.
    expect(rows[1]!.textContent).not.toMatch(/not recorded/);
  });

  it("asks for a group's shifts only when its drawer opens, under the filters the head was totalled with", async () => {
    const agentShiftRows = vi.fn().mockImplementation((query: string = "") => Promise.resolve(agentShiftRowsFor(query)));
    const person = await signIn(clientFor({ agentShiftRows }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const groups = await stats.findAllByTestId("shift-group");

    // The whole point of the split: drawing the heads costs no rows at all.
    expect(agentShiftRows).not.toHaveBeenCalled();

    await person.click(groups[0]!.querySelector("summary")!);

    await waitFor(() => expect(agentShiftRows).toHaveBeenCalledTimes(1));
    const asked = queryOf(agentShiftRows.mock.calls[0]);
    expect(asked.get("groupKey")).toBe("siqshift");
    // The first page names no cursor at all: there is no row to start after.
    expect(asked.has("afterStartedAt")).toBe(false);
    expect(asked.has("afterId")).toBe(false);
    // Same selection the head was totalled under, or a drawer lists shifts its
    // own head never counted.
    expect(asked.has("fromAt")).toBe(true);
    expect(asked.has("toExclusiveAt")).toBe(true);
    // The team is no one in particular, so the page sends no person.
    expect(asked.has("userId")).toBe(false);
  });

  it("asks for a drawer's shifts under the person picked, as its head was totalled", async () => {
    // Arrange
    const agentShiftRows = vi.fn().mockImplementation((query: string = "") => Promise.resolve(agentShiftRowsFor(query)));
    const person = await signIn(clientFor({
      agentShiftRows,
      agentShifts: vi.fn().mockImplementation(agentShiftsPerPerson),
      meStats: vi.fn().mockImplementation(meStatsPerPerson),
    }));
    const stats = await openAllStats(person);
    await stats.findAllByTestId("shift-group");
    await pickPerson(person, stats, "Sam");
    await waitFor(() => expect(stats.getAllByTestId("shift-group")).toHaveLength(1));

    // Act
    await person.click(stats.getByTestId("shift-group").querySelector("summary")!);

    // Assert: Sam's own head hangs the rows of Sam alone.
    await waitFor(() => expect(agentShiftRows).toHaveBeenCalledTimes(1));
    const asked = queryOf(agentShiftRows.mock.calls[0]);
    expect(asked.get("userId")).toBe("u1");
    expect(asked.get("groupKey")).toBe("null:unidentified-run-directory");
    expect(asked.has("fromAt")).toBe(true);
  });

  it("pages a long drawer rather than pulling the whole group at once", async () => {
    const agentShiftRows = vi.fn().mockImplementation((query: string = "") => Promise.resolve(agentShiftRowsFor(query, 1)));
    const person = await signIn(clientFor({ agentShiftRows }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const group = (await stats.findAllByTestId("shift-group"))[0]!;
    await person.click(group.querySelector("summary")!);

    // One row of two, and the drawer offers the rest.
    await person.click(await within(group).findByRole("button", { name: "Show more" }));

    await waitFor(() => expect(within(group).getAllByRole("listitem")).toHaveLength(2));
    const asked = queryOf(agentShiftRows.mock.calls.at(-1));
    // The second page starts after the row the first one ended on, named by
    // the pair the rows are ordered by rather than by a position in the list.
    expect(asked.get("afterId")).toBe("00000000-0000-4000-8000-000000000601");
    expect(asked.get("afterStartedAt")).toBe("2026-08-06T15:00:00.000Z");
    // Exhausted, so the control retires rather than asking for an empty page.
    expect(within(group).queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("neither repeats nor drops a shift when a newer one lands between two page reads", async () => {
    // The case an offset cannot survive: the server re-sorts the group on every
    // read, so a shift arriving at the head moves every row below it down by
    // one. A cursor names a shift rather than a position, so the second page
    // still starts below the row the drawer already holds.
    const started = {
      id: "00000000-0000-4000-8000-000000000600",
      source: "claude_code",
      owner: { id: "u2", name: "Alex" },
      model: "claude-sonnet-5",
      startedAt: "2026-08-06T17:00:00.000Z",
      endedAt: "2026-08-06T17:30:00.000Z",
      agentSeconds: 1_800,
      commitCount: 0,
    };
    const settled = agentShiftRowsByGroup.siqshift!;
    let all: readonly Record<string, unknown>[] = settled;
    const agentShiftRows = vi.fn().mockImplementation((query: string = "") => {
      const params = new URLSearchParams(query.replace(/^\?/, ""));
      const serving = params.get("groupKey") === "siqshift" ? all : [];
      all = [started, ...settled];
      const afterId = params.get("afterId");
      const start = afterId === null ? 0 : serving.findIndex((row) => row.id === afterId) + 1;
      const shifts = serving.slice(start, start + 1);
      const last = shifts.at(-1);
      return Promise.resolve({
        filters: {},
        shifts,
        nextCursor: last === undefined || start + shifts.length >= serving.length
          ? null
          : { startedAt: last.startedAt, id: last.id },
      });
    });
    const person = await signIn(clientFor({ agentShiftRows }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const group = (await stats.findAllByTestId("shift-group"))[0]!;
    await person.click(group.querySelector("summary")!);

    await person.click(await within(group).findByRole("button", { name: "Show more" }));

    // Two distinct shifts in order - an offset would have served the first one
    // twice and never reached the second. The newer arrival is above both, so
    // paging down cannot reach it; reopening the drawer is what shows it.
    await waitFor(() => expect(group.querySelectorAll(".shift-row .shift-when")).toHaveLength(2));
    expect([...group.querySelectorAll(".shift-facts")].map((row) => row.textContent))
      .toEqual(["Claude Code · Alex · claude-opus-5 · 2 commits", "Claude Code · Alex"]);
    // Spent, so the control retires rather than sitting there asking again for
    // a row the drawer already holds.
    expect(within(group).queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("says so inside the drawer when a page fails, and asks again on the next open", async () => {
    // Deliberately not a retry on a timer: a failing page that re-fetches
    // itself would hammer the endpoint this whole split exists to quieten. The
    // reader reopening the drawer is the retry.
    const agentShiftRows = vi.fn()
      .mockRejectedValueOnce(new Error("nope"))
      .mockImplementation((query: string = "") => Promise.resolve(agentShiftRowsFor(query)));
    const person = await signIn(clientFor({ agentShiftRows }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);
    const group = (await stats.findAllByTestId("shift-group"))[0]!;
    const head = group.querySelector("summary")!;
    await person.click(head);

    expect(await within(group).findByRole("alert")).toHaveTextContent("These shifts could not be loaded.");
    // The head is read from the aggregate, so a failed drawer cannot empty it.
    expect(group).toHaveTextContent("2 shifts");
    expect(group).toHaveTextContent("50% held");

    await person.click(head);
    await person.click(head);

    await waitFor(() => expect(within(group).getAllByRole("listitem")).toHaveLength(2));
    expect(within(group).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says nobody worked rather than rendering an empty map", async () => {
    const person = await signIn(clientFor({
      agentShifts: vi.fn().mockResolvedValue({ filters: {}, totalAgentSeconds: 0, people: [], hourly: [], groups: [], runtimes: [] }),
    }));
    await screen.findByRole("heading", { name: "Lumen Studio" });

    const stats = await openAllStats(person);

    expect(await stats.findAllByText("No agent worked in this range.")).toHaveLength(2);
    expect(stats.queryByTestId("shift-group")).not.toBeInTheDocument();
  });
});

describe("signing out", () => {
  it("clears the person picked, so the next sign-in opens on the team", async () => {
    // Arrange
    const agentShifts = vi.fn().mockImplementation(agentShiftsPerPerson);
    const meStats = vi.fn().mockImplementation(meStatsPerPerson);
    const person = await signIn(clientFor({ agentShifts, meStats }));
    const stats = await openAllStats(person);
    await stats.findByLabelText("Totals");
    await pickPerson(person, stats, "Sam");
    await stats.findByLabelText("Totals for Sam");
    await person.click(screen.getByRole("button", { name: "Close all stats" }));

    // Act
    const settings = await openSettings(person);
    await person.click(settings.getByRole("button", { name: "Sign out" }));
    await signInAgain(person);
    const reopened = await openAllStats(person);

    // Assert
    expect(await reopened.findByLabelText("Totals")).toBeInTheDocument();
    expect(reopened.queryByLabelText("Totals for Sam")).not.toBeInTheDocument();
    await waitFor(() => expect(queryOf(agentShifts.mock.calls.at(-1)).has("userId")).toBe(false));
  });
});

describe("the home page's example", () => {
  /// The landing page draws a made-up workspace; its figures are fixed.
  const example = async () => {
    render(<App client={clientFor()} />);
    const preview = await screen.findByRole("figure");
    return within(preview);
  };

  it("draws the same dashboard as the app: one totals row, no tabs, the board and the cards", async () => {
    // Act
    const preview = await example();

    // Assert
    expect(preview.getAllByLabelText(/^Totals/)).toHaveLength(1);
    expect(within(preview.getByLabelText("Totals")).getAllByRole("term").map((term) => term.textContent))
      .toEqual(["Tokens", "Active time", "Agent time"]);
    expect(preview.queryByRole("group", { name: "Humans or agents" })).toBeNull();
    expect(preview.queryByRole("tab")).toBeNull();
    expect(preview.getByRole("table", { name: "People" })).toBeInTheDocument();
    for (const card of ["Over time", "Agents"]) {
      expect(preview.getByRole("region", { name: card })).toBeInTheDocument();
    }
    expect(preview.queryByRole("region", { name: "Projects" })).toBeNull();
  });

  it("shows each example person's tokens in and out and names no project beside them", async () => {
    // Act
    const preview = await example();

    // Assert
    const board = within(preview.getByRole("table", { name: "People" }));
    for (const row of board.getAllByRole("row").slice(1)) {
      expect(row.querySelectorAll("td.is-tokens .tv-cell-line")).toHaveLength(2);
      expect(row).toHaveTextContent(/[\d.]+[kMB]? in [\d.]+[kMB]? out/);
      expect(row.querySelector(".project-icon")).toBeNull();
    }
  });

  it("draws the example's one chart with lines and token bars, and the same legend as the app", async () => {
    // Act
    const preview = await example();

    // Assert
    const chart = preview.getByTestId("work-chart");
    expect(preview.getAllByTestId("work-chart")).toHaveLength(1);
    expect(chart.querySelectorAll("path[data-series]")).toHaveLength(2);
    expect(chart.querySelectorAll("g[data-bar]").length).toBeGreaterThan(0);
    expect(within(chart).getAllByRole("button").map((key) => key.textContent)).toEqual(["Active time", "Agent time", "Tokens"]);
  });

  it("points every card at a teammate when the board picks one, and back at the team from Everyone", async () => {
    // Arrange
    const person = userEvent.setup();
    const preview = await example();
    const teamActive = totalFigure(preview, "Active time")?.textContent;

    // Act
    await person.click(preview.getByRole("button", { name: "Show Jordan Lee's work" }));

    // Assert
    expect(preview.getByLabelText("Totals for Jordan Lee")).toBeInTheDocument();
    expect(totalFigure(preview, "Active time", "Jordan Lee")?.textContent).not.toBe(teamActive);
    expect(preview.getAllByLabelText(/^Totals/)).toHaveLength(1);

    // Act
    await person.click(preview.getByRole("button", { name: "Everyone" }));

    // Assert
    expect(totalFigure(preview, "Active time")?.textContent).toBe(teamActive);
  });
});

// The leading bytes of a JPEG, which is all the picture checks read.
const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01];
const JPEG_DATA_URL = `data:image/jpeg;base64,${btoa(String.fromCharCode(...JPEG_BYTES))}`;
const PICTURE_VERSION = "0123456789abcdef";

const jpegFile = (): File => new File([new Uint8Array(JPEG_BYTES)], "me.jpg", { type: "image/jpeg" });

/// The team view with Sam wearing a picture.
const reportWithSamsPicture = {
  ...workspaceReport,
  members: teamMembers.map((member) => (
    member.user.id === "u1" ? { ...member, user: { ...member.user, pictureVersion: PICTURE_VERSION } } : member
  )),
};

/// Opens settings and unfolds its Profile picture group, returning the group.
async function openPictureGroup(person: Person) {
  const summary = (await openSettings(person)).getByText("Profile picture");
  await person.click(summary);
  const group = summary.closest("details");
  if (group === null) throw new Error("The Profile picture summary is outside its group.");
  return group;
}

/// Opens the sign-up form, picks a picture first, then fills and sends it.
async function signUpWithPicture(person: Person) {
  await person.click((await screen.findAllByRole("button", { name: "Create account" }))[0]!);
  await person.upload(screen.getByLabelText("Add a picture"), jpegFile());
  await screen.findByLabelText("Change picture");
  await person.type(screen.getByLabelText("Name"), "Alex Morgan");
  await person.type(screen.getByLabelText("Email"), "alex@example.com");
  await person.type(screen.getByLabelText("Password"), "long-enough-password");
  await person.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create account" }));
}

describe("profile pictures", () => {
  // jsdom draws nothing, so the crop runs on stand-ins: any picture opens as
  // 400 by 300, and the canvas hands back the small JPEG above.
  let restoreDrawing = (): void => undefined;
  beforeEach(() => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 400, height: 300, close: vi.fn() })));
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((callback) => callback(new Blob([new Uint8Array(JPEG_BYTES)], { type: "image/jpeg" })));
    restoreDrawing = () => {
      getContext.mockRestore();
      toBlob.mockRestore();
      vi.unstubAllGlobals();
    };
  });
  afterEach(() => restoreDrawing());

  it("shows a teammate's picture on the board and under the page's name for them, read once, with initials for anyone without one", async () => {
    // Arrange
    const memberPicture = vi.fn().mockResolvedValue(new Uint8Array(JPEG_BYTES));
    const person = await signIn(clientFor({ memberPicture, workspace: vi.fn().mockResolvedValue(reportWithSamsPicture) }));

    // Act
    const stats = await openAllStats(person);
    const [, samRow, ownRow] = within(await stats.findByRole("table", { name: "People" })).getAllByRole("row");
    await pickPerson(person, stats, "Sam");

    // Assert
    await waitFor(() => expect(samRow?.querySelector("img.member-avatar")).toHaveAttribute("src", JPEG_DATA_URL));
    expect(ownRow?.querySelector(".member-avatar")).toHaveTextContent(/^A$/);
    const subject = (await stats.findByText("Sam", { selector: ".tv-subject-name" })).closest(".tv-subject")!;
    await waitFor(() => expect(subject.querySelector("img.member-avatar")).toHaveAttribute("src", JPEG_DATA_URL));
    expect(memberPicture).toHaveBeenCalledTimes(1);
    expect(memberPicture).toHaveBeenCalledWith("u1", PICTURE_VERSION);
  });

  it("shows a teammate's picture beside their name on Live now", async () => {
    // Arrange
    const person = await signIn(clientFor({
      memberPicture: vi.fn().mockResolvedValue(new Uint8Array(JPEG_BYTES)),
      workspace: vi.fn().mockResolvedValue(reportWithSamsPicture),
      liveAgentSessions: vi.fn().mockResolvedValue({
        people: [
          { owner: { id: "u2", name: "Alex" }, sessions: [runningSession({ id: 2, source: "claude_code", repo: "siqshift", model: null, ago: 600, state: null })] },
          { owner: { id: "u1", name: "Sam" }, sessions: [runningSession({ id: 3, source: "codex", repo: "quartermaster", model: null, ago: 45, state: null })] },
        ],
      }),
    }));

    // Act
    const stats = await openAllStats(person);
    const live = await stats.findByTestId("live-sessions");

    // Assert: Sam's picture arrives, and Alex, who has none, keeps his initial.
    await waitFor(() => expect(live.querySelector(".live-person-head img.member-avatar")).toHaveAttribute("src", JPEG_DATA_URL));
    expect(live.querySelector(".live-person-head .member-avatar")).toHaveTextContent("A");
  });

  it("keeps a teammate's initials when their picture cannot be read", async () => {
    // Arrange
    const memberPicture = vi.fn().mockRejectedValue(new ClientError("transient", "Cannot reach the server."));
    const person = await signIn(clientFor({ memberPicture, workspace: vi.fn().mockResolvedValue(reportWithSamsPicture) }));

    // Act
    const stats = await openAllStats(person);
    const [, samRow] = within(await stats.findByRole("table", { name: "People" })).getAllByRole("row");
    await waitFor(() => expect(memberPicture).toHaveBeenCalled());

    // Assert
    expect(samRow?.querySelector(".member-avatar")).toHaveTextContent(/^S$/);
    expect(samRow?.querySelector("img")).toBeNull();
  });

  it("asks again for a picture whose read failed at the next refresh, and shows it once it arrives", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // Arrange: the first read meets a server that is briefly out of reach.
      const memberPicture = vi.fn()
        .mockRejectedValueOnce(new ClientError("transient", "Cannot reach the server."))
        .mockResolvedValue(new Uint8Array(JPEG_BYTES));
      const person = await signIn(clientFor({ memberPicture, workspace: vi.fn().mockResolvedValue(reportWithSamsPicture) }));
      const stats = await openAllStats(person);
      const [, samRow] = within(await stats.findByRole("table", { name: "People" })).getAllByRole("row");
      await waitFor(() => expect(memberPicture).toHaveBeenCalledTimes(1));

      // Act: the page's next refresh.
      await vi.advanceTimersByTimeAsync(TODAY_REFRESH_MS);

      // Assert
      await waitFor(() => expect(samRow?.querySelector("img.member-avatar")).toHaveAttribute("src", JPEG_DATA_URL));
      expect(memberPicture).toHaveBeenCalledTimes(2);
      expect(memberPicture).toHaveBeenLastCalledWith("u1", PICTURE_VERSION);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { label: "put up", before: null, after: PICTURE_VERSION, control: "Change picture", removeButtons: 1 },
    { label: "taken down", before: PICTURE_VERSION, after: null, control: "Add a picture", removeButtons: 0 },
  ])("shows in settings a picture $label from another device since the page loaded", async ({ before, after, control, removeButtons }) => {
    // Arrange: /me answers the page's load before the change, and every read after it.
    const person = await signIn(clientFor({
      me: vi.fn()
        .mockResolvedValueOnce({ user: { ...self, pictureVersion: before } })
        .mockResolvedValue({ user: { ...self, pictureVersion: after } }),
      memberPicture: vi.fn().mockResolvedValue(new Uint8Array(JPEG_BYTES)),
    }));

    // Act
    const group = within(await openPictureGroup(person));

    // Assert
    expect(await group.findByLabelText(control)).toBeInTheDocument();
    expect(group.queryAllByRole("button", { name: "Remove" })).toHaveLength(removeButtons);
  });

  it("puts up the picture a member picks in settings as a small square and shows it as theirs", async () => {
    // Arrange: /me names whatever picture the server holds.
    let held: string | null = null;
    const uploadPicture = vi.fn().mockImplementation(async () => {
      held = PICTURE_VERSION;
      return { user: { ...self, pictureVersion: PICTURE_VERSION } };
    });
    const memberPicture = vi.fn().mockResolvedValue(new Uint8Array(JPEG_BYTES));
    const person = await signIn(clientFor({
      uploadPicture,
      memberPicture,
      me: vi.fn().mockImplementation(async () => ({ user: { ...self, pictureVersion: held } })),
    }));
    const group = within(await openPictureGroup(person));

    // Act
    await person.upload(group.getByLabelText("Add a picture"), jpegFile());

    // Assert
    await waitFor(() => expect(uploadPicture).toHaveBeenCalledWith(new Uint8Array(JPEG_BYTES)));
    expect(await group.findByLabelText("Change picture")).toBeInTheDocument();
    expect(group.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    await waitFor(() => expect(memberPicture).toHaveBeenCalledWith(self.id, PICTURE_VERSION));
  });

  it.each([
    ["a text file", new File(["not a picture"], "notes.txt", { type: "text/plain" })],
    ["a file named as a JPEG whose bytes are not one", new File(["not a picture"], "me.jpg", { type: "image/jpeg" })],
  ])("refuses %s before sending anything", async (_case, file) => {
    // Arrange: a person can pick any file once the dialog shows all files.
    const uploadPicture = vi.fn();
    const person = await signIn(clientFor({ uploadPicture }), userEvent.setup({ applyAccept: false }));
    const group = within(await openPictureGroup(person));

    // Act
    await person.upload(group.getByLabelText("Add a picture"), file);

    // Assert
    expect(await screen.findByText("Pick a JPG, PNG or WebP picture.")).toHaveAttribute("role", "alert");
    expect(uploadPicture).not.toHaveBeenCalled();
  });

  it("says why a picture could not be put up and keeps the field as it was", async () => {
    // Arrange
    const uploadPicture = vi.fn().mockRejectedValue(new ClientError("transient", "The server is unavailable. Try again shortly."));
    const person = await signIn(clientFor({ uploadPicture }));
    const group = within(await openPictureGroup(person));

    // Act
    await person.upload(group.getByLabelText("Add a picture"), jpegFile());

    // Assert
    expect(await screen.findByText("The server is unavailable. Try again shortly.")).toHaveAttribute("role", "alert");
    await waitFor(() => expect(group.getByLabelText("Add a picture")).toBeEnabled());
    expect(group.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("takes the member's picture down and shows their initials again", async () => {
    // Arrange: /me names whatever picture the server holds.
    let held: string | null = PICTURE_VERSION;
    const removePicture = vi.fn().mockImplementation(async () => {
      held = null;
      return { user: { ...self, pictureVersion: null } };
    });
    const person = await signIn(clientFor({
      me: vi.fn().mockImplementation(async () => ({ user: { ...self, pictureVersion: held } })),
      memberPicture: vi.fn().mockResolvedValue(new Uint8Array(JPEG_BYTES)),
      removePicture,
    }));
    const group = await openPictureGroup(person);
    await waitFor(() => expect(group.querySelector("img.member-avatar")).toHaveAttribute("src", JPEG_DATA_URL));

    // Act
    await person.click(within(group).getByRole("button", { name: "Remove" }));

    // Assert
    expect(await within(group).findByLabelText("Add a picture")).toBeInTheDocument();
    expect(removePicture).toHaveBeenCalledTimes(1);
    expect(group.querySelector(".member-avatar")).toHaveTextContent(/^A$/);
  });

  it("puts up the picture picked at sign-up once the account exists", async () => {
    // Arrange
    const signUp = vi.fn().mockResolvedValue(undefined);
    const uploadPicture = vi.fn().mockResolvedValue({ user: { ...self, pictureVersion: PICTURE_VERSION } });
    const person = userEvent.setup();
    render(<App client={clientFor({ signUp, uploadPicture })} />);

    // Act
    await signUpWithPicture(person);

    // Assert
    expect(await screen.findByRole("heading", { name: /the app/i })).toBeInTheDocument();
    expect(uploadPicture).toHaveBeenCalledWith(new Uint8Array(JPEG_BYTES));
    expect(signUp.mock.invocationCallOrder[0]).toBeLessThan(uploadPicture.mock.invocationCallOrder[0] ?? 0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the new account and says so when the sign-up picture does not go up", async () => {
    // Arrange
    const uploadPicture = vi.fn().mockRejectedValue(new ClientError("transient", "The server is unavailable. Try again shortly."));
    const person = userEvent.setup();
    render(<App client={clientFor({ uploadPicture })} />);

    // Act
    await signUpWithPicture(person);

    // Assert
    expect(await screen.findByRole("heading", { name: /the app/i })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your picture did not upload: The server is unavailable. Try again shortly. Add it again in settings.",
    );
  });
});
