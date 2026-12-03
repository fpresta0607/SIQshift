import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { test, expect, type Page } from "@playwright/test";

/**
 * Pictures of the two screens a pull request about the filing header changes,
 * taken of the real apps with invented data: the main screen with its project
 * picker open, and the All stats page with its date range and project filter.
 *
 * The web app is the preview build with its auth and API origins answered by
 * `page.route`. The desktop app is its real vite bundle served from a fake
 * origin to a page whose Tauri bridge is stubbed, so every command the app's
 * `defaultBridge` sends gets fixture data that its own decoders accept. A
 * request or command nothing answers is recorded and fails the test.
 */
test.describe.configure({ mode: "default" });

const WEB_AUTH_ORIGIN = "http://127.0.0.1:9";
const DESKTOP_ORIGIN = "http://desktop.test";
const DESKTOP_DIST = fileURLToPath(new URL("../../apps/desktop/dist/", import.meta.url));

const id = (number: number): string => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const IDS = {
  organization: id(900),
  alex: id(1),
  sam: id(2),
  jordan: id(3),
  general: id(10),
  clientWork: id(11),
  research: id(12),
  deviceId: id(300),
};

const ORGANIZATION = { id: IDS.organization, name: "Lumen Studio", inviteCode: "ACDEF-GHJKM" };

const daysAgoIso = (days: number): string => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString();
};

const PROJECTS = [
  { id: IDS.general, name: "General", icon: "grid", color: "#a3b3c2", createdAt: daysAgoIso(60), isDefault: true },
  { id: IDS.clientWork, name: "Client work", icon: "rocket", color: "#ff9d8a", createdAt: daysAgoIso(45), isDefault: false },
  { id: IDS.research, name: "Research", icon: "flask", color: "#f5c26b", createdAt: daysAgoIso(30), isDefault: false },
];

/// Local hour starts of one day: the working day behind it, or today up to now.
const hourStarts = (daysAgo: number): string[] => {
  const nowHour = new Date().getHours();
  const hours = daysAgo === 0
    ? Array.from({ length: Math.min(nowHour, 6) + 1 }, (_, index) => nowHour - Math.min(nowHour, 6) + index)
    : Array.from({ length: 9 }, (_, index) => 9 + index);
  return hours.map((hour) => {
    const start = new Date();
    start.setDate(start.getDate() - daysAgo);
    start.setHours(hour, 0, 0, 0);
    return start.toISOString();
  });
};

const dayStarts = (daysAgo: number): string => {
  const start = new Date();
  start.setDate(start.getDate() - daysAgo);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
};

type HourlyKind = "time" | "agents";

/// One bucket per working hour, on a gentle wave so the chart has a shape.
const hourlyOver = (days: number, kind: HourlyKind) =>
  Array.from({ length: days }, (_, daysAgo) => daysAgo).reverse().flatMap((daysAgo) =>
    hourStarts(daysAgo).map((hourStart, index) => ({
      hourStart,
      activeSeconds: kind === "agents" ? 0 : Math.round(1_800 + 1_000 * Math.sin((index + daysAgo * 2) / 1.7)),
      agentSeconds: Math.round(1_500 + 900 * Math.cos((index + daysAgo) / 2.1)),
      inputTokens: null,
      outputTokens: null,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
    })));

const tokenBucketsOver = (starts: readonly string[], weight: number) =>
  starts.map((start, index) => {
    const tokensIn = Math.round((90_000 + ((index * 13) % 7) * 40_000) * weight);
    const tokensOut = Math.round(tokensIn / 12);
    return { start, tokensIn, tokensOut, tokens: tokensIn + tokensOut };
  });

const sumTokens = (buckets: readonly { tokens: number }[]): number => buckets.reduce((total, bucket) => total + bucket.tokens, 0);

/// Everything both apps read, shaped for a range: today, or the last seven days.
function fixturesFor(range: "today" | "7d") {
  const days = range === "today" ? 1 : 7;
  const scale = range === "today" ? 1 : 5;
  const tokenStarts = range === "today"
    ? hourStarts(0)
    : Array.from({ length: days }, (_, daysAgo) => dayStarts(daysAgo)).reverse();
  const bucketSeconds = range === "today" ? 3_600 : 86_400;

  const members = [
    { rank: 1, user: { id: IDS.alex, name: "Alex Morgan", pictureVersion: null }, activeSeconds: 17_400 * scale, agentSeconds: 21_600 * scale, project: { id: IDS.clientWork, name: "Client work" } },
    { rank: 2, user: { id: IDS.sam, name: "Sam Rivera", pictureVersion: null }, activeSeconds: 12_600 * scale, agentSeconds: 5_400 * scale, project: { id: IDS.general, name: "General" } },
    { rank: 3, user: { id: IDS.jordan, name: "Jordan Lee", pictureVersion: null }, activeSeconds: 9_000 * scale, agentSeconds: 10_800 * scale, project: { id: IDS.research, name: "Research" } },
  ];
  const workspace = {
    filters: {},
    activeSeconds: members.reduce((total, member) => total + member.activeSeconds, 0),
    agentSeconds: members.reduce((total, member) => total + member.agentSeconds, 0),
    hourly: hourlyOver(days, "time"),
    projects: [
      { project: { id: IDS.general, name: "General", icon: "grid", color: "#a3b3c2" }, durationSeconds: 15_600 * scale },
      { project: { id: IDS.clientWork, name: "Client work", icon: "rocket", color: "#ff9d8a" }, durationSeconds: 12_600 * scale },
      { project: { id: IDS.research, name: "Research", icon: "flask", color: "#f5c26b" }, durationSeconds: 10_800 * scale },
    ],
    agents: [
      { source: "claude_code", durationSeconds: 30_600 * scale },
      { source: "codex", durationSeconds: 7_200 * scale },
    ],
    members,
  };

  // The signed-in member's own day, which the main screen's Today card reads.
  const today = {
    filters: {},
    totalDurationSeconds: 20_400,
    attributedSeconds: 18_000,
    unattributedSeconds: 2_400,
    activeSeconds: 17_400,
    agentSeconds: 21_600,
    concurrency: { t0Seconds: 5_400, t1Seconds: 7_200, t2Seconds: 3_600, t3PlusSeconds: 1_200, awaySeconds: 0 },
    byAgent: [
      { source: "claude_code", model: "claude-opus-5", durationSeconds: 15_600, sessionCount: 5, maxConcurrent: 3, medianSeconds: 2_400 },
      { source: "codex", model: null, durationSeconds: 6_000, sessionCount: 2, maxConcurrent: 1, medianSeconds: 3_000 },
    ],
    hourly: hourlyOver(1, "time"),
    projects: [
      { project: { id: IDS.general, name: "General" }, durationSeconds: 9_000, attributedSeconds: 8_400, unattributedSeconds: 600, sessionCount: 4 },
      { project: { id: IDS.clientWork, name: "Client work" }, durationSeconds: 7_200, attributedSeconds: 6_600, unattributedSeconds: 600, sessionCount: 3 },
      { project: { id: IDS.research, name: "Research" }, durationSeconds: 4_200, attributedSeconds: 3_000, unattributedSeconds: 1_200, sessionCount: 2 },
    ],
    apps: [
      { processName: "Code.exe", durationSeconds: 7_800 },
      { processName: "chrome.exe", durationSeconds: 4_200 },
      { processName: "WindowsTerminal.exe", durationSeconds: 3_000 },
      { processName: "slack.exe", durationSeconds: 1_200 },
    ],
    sites: [],
    agents: [],
  };

  const generalBuckets = tokenBucketsOver(tokenStarts, 1);
  const clientBuckets = tokenBucketsOver(tokenStarts, 0.7);
  const researchBuckets = tokenBucketsOver(tokenStarts, 0.4);
  const allBuckets = generalBuckets.map((bucket, index) => {
    const parts = [bucket, clientBuckets[index]!, researchBuckets[index]!];
    const tokensIn = parts.reduce((total, part) => total + part.tokensIn, 0);
    const tokensOut = parts.reduce((total, part) => total + part.tokensOut, 0);
    return { start: bucket.start, tokensIn, tokensOut, tokens: tokensIn + tokensOut };
  });
  const tokensIn = allBuckets.reduce((total, bucket) => total + bucket.tokensIn, 0);
  const tokensOut = allBuckets.reduce((total, bucket) => total + bucket.tokensOut, 0);
  const agentShifts = {
    filters: {},
    totalAgentSeconds: workspace.agentSeconds,
    people: [
      { owner: { id: IDS.alex, name: "Alex Morgan" }, agentSeconds: 21_600 * scale, shiftCount: 6, tokens: { tokensIn: Math.round(tokensIn * 0.5), tokensOut: Math.round(tokensOut * 0.5), tokens: Math.round((tokensIn + tokensOut) * 0.5) } },
      { owner: { id: IDS.jordan, name: "Jordan Lee" }, agentSeconds: 10_800 * scale, shiftCount: 3, tokens: { tokensIn: Math.round(tokensIn * 0.3), tokensOut: Math.round(tokensOut * 0.3), tokens: Math.round((tokensIn + tokensOut) * 0.3) } },
      { owner: { id: IDS.sam, name: "Sam Rivera" }, agentSeconds: 5_400 * scale, shiftCount: 2, tokens: null },
    ],
    hourly: hourlyOver(days, "agents"),
    groups: [
      { groupKey: "lumen-site", repo: "lumen-site", nullCause: null, agentSeconds: 23_400 * scale, shiftCount: 7, heldRate: 0.75, tokens: Math.round((tokensIn + tokensOut) * 0.6) },
      { groupKey: "field-notebooks", repo: "field-notebooks", nullCause: null, agentSeconds: 10_800 * scale, shiftCount: 3, heldRate: null, tokens: Math.round((tokensIn + tokensOut) * 0.3) },
      { groupKey: "null:no-working-directory", repo: null, nullCause: "no-working-directory", agentSeconds: 3_600 * scale, shiftCount: 1, heldRate: null, tokens: Math.round((tokensIn + tokensOut) * 0.1) },
    ],
    tokenTotals: { tokensIn, tokensOut, tokens: tokensIn + tokensOut },
    tokenChart: {
      bucketSeconds,
      buckets: allBuckets,
      projects: [
        { project: { id: IDS.general, name: "General" }, tokens: sumTokens(generalBuckets), buckets: generalBuckets },
        { project: { id: IDS.clientWork, name: "Client work" }, tokens: sumTokens(clientBuckets), buckets: clientBuckets },
        { project: { id: IDS.research, name: "Research" }, tokens: sumTokens(researchBuckets), buckets: researchBuckets },
      ],
    },
    runtimes: [
      { source: "claude_code", agentSeconds: 30_600 * scale, shiftCount: 9, tokens: Math.round((tokensIn + tokensOut) * 0.85) },
      { source: "codex", agentSeconds: 7_200 * scale, shiftCount: 2, tokens: Math.round((tokensIn + tokensOut) * 0.15) },
    ],
  };

  const live = {
    people: [
      {
        owner: { id: IDS.sam, name: "Sam Rivera" },
        sessions: [{
          id: id(701),
          source: "claude_code",
          description: "Claude Code in lumen-site",
          repo: "lumen-site",
          project: { id: IDS.general, name: "General" },
          model: "claude-opus-5",
          startedAt: new Date(Date.now() - 42 * 60_000).toISOString(),
          state: "working",
        }],
      },
      {
        owner: { id: IDS.jordan, name: "Jordan Lee" },
        sessions: [{
          id: id(702),
          source: "codex",
          description: "Codex in field-notebooks",
          repo: "field-notebooks",
          project: { id: IDS.research, name: "Research" },
          model: "gpt-5.6-sol",
          startedAt: new Date(Date.now() - 9 * 60_000).toISOString(),
          state: "waiting",
        }],
      },
    ],
  };

  return { workspace, today, agentShifts, live };
}

/// The two Google Fonts requests both stylesheets make: no network in a picture run.
async function stubFonts(page: Page): Promise<void> {
  await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ contentType: "text/css", body: "" }));
  await page.route("https://fonts.gstatic.com/**", (route) => route.abort());
}

interface Answer {
  status?: number;
  body: unknown;
}

/**
 * The signed-in web app: the auth service hands out a token, and the API
 * answers every read the main screen and All stats make. Anything else is
 * recorded and answered 501, and the returned list is asserted empty at the
 * end of each test.
 */
async function signInWeb(page: Page): Promise<string[]> {
  const fixtures = fixturesFor("7d");
  const answers: Record<string, Answer> = {
    "GET /auth/token": { body: { token: "fake-token" } },
    "POST /api/organization/claim-admin": { status: 409, body: { error: { message: "A workspace administrator already exists." } } },
    "GET /api/organization": { body: { organization: ORGANIZATION } },
    "GET /api/me": { body: { user: { id: IDS.alex, email: "alex@example.com", name: "Alex Morgan", role: "admin", pictureVersion: null } } },
    "GET /api/projects": {
      body: {
        projects: PROJECTS.map((project) => ({ ...project, isArchived: false })),
        selectedProjectId: null,
      },
    },
    "GET /api/me/preferences": { body: { scope: "all", range: "7d" } },
    "PUT /api/me/preferences": { body: { scope: "all", range: "7d" } },
    "GET /api/me/stats": { body: fixtures.today },
    "GET /api/reports/workspace": { body: fixtures.workspace },
    "GET /api/reports/agent-shifts": { body: fixtures.agentShifts },
    "GET /api/reports/agent-shifts/rows": { body: { filters: {}, shifts: [], nextCursor: null } },
    "GET /api/reports/agent-sessions/live": { body: fixtures.live },
    "GET /api/devices": { body: { devices: [] } },
  };
  const unanswered: string[] = [];
  await stubFonts(page);
  await page.route(`${WEB_AUTH_ORIGIN}/**`, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": request.headers()["origin"] ?? "*",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    };
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    const answer = answers[key];
    if (answer === undefined) {
      unanswered.push(key);
      await route.fulfill({ status: 501, headers, json: { error: { message: `Nothing answers ${key}.` } } });
      return;
    }
    await route.fulfill({ status: answer.status ?? 200, headers, json: answer.body });
  });
  return unanswered;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

/**
 * The signed-in desktop app: its built bundle served from a fake origin, and
 * a stub of Tauri's internals that answers each command `defaultBridge` sends.
 * A command with no entry is recorded on the page and rejected; the test reads
 * that list back through `unstubbedCommands`.
 */
async function openDesktop(page: Page): Promise<void> {
  const fixtures = fixturesFor("today");
  const projects = PROJECTS.map(({ id: projectId, name, color, icon, createdAt }) => ({ id: projectId, name, color, icon, createdAt }));
  const commands: Record<string, unknown> = {
    timer_bootstrap: {
      kind: "ready",
      user: { id: IDS.alex, email: "alex@example.com", name: "Alex Morgan", pictureVersion: null },
      projects,
      defaultProjectId: IDS.general,
      selectedProjectId: null,
    },
    org_overview: { organization: ORGANIZATION },
    preferences_get: { scope: "all", range: "7d" },
    monitor_status: {
      enabled: true,
      running: true,
      observing: true,
      lastPollAgeSeconds: 3,
      lastUploadAt: new Date().toISOString(),
      segmentBacklog: 0,
      agentBacklog: 0,
      sessionBacklog: 0,
      hooks: [{ source: "claude_code", detected: true, installed: true, needsYou: false, configPath: "~/.claude/settings.json" }],
      agentActive: null,
      currentSession: {
        projectId: IDS.general,
        attribution: "default",
        since: new Date(Date.now() - 25 * 60_000).toISOString(),
        idleSeconds: 0,
        apps: [{ processName: "Code.exe", durationSeconds: 900 }],
      },
      openSpan: null,
      agentSessions: [],
      selectedProjectId: null,
    },
    browser_status: [],
    permissions_status: [],
    app_is_translocated: false,
    update_is_failing: false,
    me_stats: fixtures.today,
    workspace_report: fixtures.workspace,
    agent_shifts: fixtures.agentShifts,
    agent_live_sessions: fixtures.live,
    agent_shift_rows: { shifts: [], nextCursor: null },
    app_icons: {},
    quota_status: { status: "ready", checkedAt: null, detail: null, providers: [] },
    project_repositories: [],
    settings_get: { enabled: true, awayThresholdMinutes: 10, agentOverrideEnabled: true, browserAutoInstall: true, agentUsageCapture: true, deviceId: IDS.deviceId },
    "plugin:event|listen": 1,
    "plugin:event|unlisten": null,
    "plugin:window|is_visible": true,
    "plugin:window|is_minimized": false,
  };

  await stubFonts(page);
  await page.route(`${DESKTOP_ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    const relative = normalize(pathname === "/" ? "index.html" : pathname.slice(1));
    // A path that climbs out of dist is never a bundle file.
    if (relative.startsWith("..")) {
      await route.fulfill({ status: 404, body: "" });
      return;
    }
    try {
      const body = await readFile(join(DESKTOP_DIST, relative));
      await route.fulfill({ status: 200, contentType: CONTENT_TYPES[extname(relative)] ?? "application/octet-stream", body });
    } catch {
      await route.fulfill({ status: 404, body: `${pathname} is not in the desktop bundle.` });
    }
  });

  await page.addInitScript((stubbed) => {
    const callbacks = new Map<number, (payload: unknown) => void>();
    const unstubbed: string[] = [];
    let nextCallbackId = 1;
    Object.assign(window, {
      unstubbedCommands: unstubbed,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        transformCallback: (callback: (payload: unknown) => void): number => {
          const callbackId = nextCallbackId++;
          callbacks.set(callbackId, callback);
          return callbackId;
        },
        unregisterCallback: (callbackId: number): void => {
          callbacks.delete(callbackId);
        },
        convertFileSrc: (path: string): string => path,
        invoke: (command: string): Promise<unknown> => {
          if (!(command in stubbed)) {
            unstubbed.push(command);
            return Promise.reject({ kind: "unknown", message: `Nothing stubs the ${command} command.` });
          }
          return Promise.resolve(stubbed[command]);
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (): void => undefined },
    });
  }, commands);

  await page.goto(`${DESKTOP_ORIGIN}/`);
}

const unstubbedCommands = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { unstubbedCommands: string[] }).unstubbedCommands);

/// The Today card has drawn its rows: the picture is of a screen with data in it.
async function expectTodayRows(page: Page): Promise<void> {
  await expect(page.getByTestId("project-list")).toBeVisible();
  await expect(page.getByTestId("project-list")).toContainText("Client work");
  await expect(page.getByTestId("session-app-list")).toBeVisible();
}

async function expectNoErrors(page: Page): Promise<void> {
  await expect(page.getByRole("alert")).toHaveCount(0);
}

const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name), fullPage: true });

/// The main screen asks nothing about projects: no Change link, no picker.
async function expectNoProjectChoice(page: Page): Promise<void> {
  await expect(page.getByTestId("filing-change")).toHaveCount(0);
  await expect(page.getByTestId("project-picker")).toHaveCount(0);
  await expect(page.getByRole("radiogroup")).toHaveCount(0);
}

/// All stats reads every project, so its head has the date range and no project filter.
async function openAllStats(page: Page) {
  await expectTodayRows(page);
  await page.getByTestId("all-stats-trigger").click();
  const stats = page.getByRole("dialog", { name: "All stats" });
  await expect(stats).toBeVisible();
  await expect(stats.getByRole("group", { name: "Date range" })).toBeVisible();
  await expect(stats.getByRole("table", { name: "People" })).toContainText("Sam Rivera");
  await expect(stats).not.toContainText("Loading");
  return stats;
}

/// The settings panel's Projects group, opened, where a project is now made.
async function openProjectsSettings(page: Page) {
  await expectTodayRows(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const projects = page.locator("details.settings-group", { has: page.locator("summary", { hasText: /^Projects$/ }) });
  await projects.locator("summary").click();
  await expect(projects.getByTestId("project-manage-list")).toContainText("Client work");
  await projects.evaluate((group) => group.scrollIntoView({ block: "end" }));
  return projects;
}

for (const width of [1200, 400]) {
  test.describe(`desktop at ${width}px`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      await openDesktop(page);
    });

    test(`main screen files time without asking for a project at ${width}px`, async ({ page }) => {
      await expectTodayRows(page);
      await expect(page.getByTestId("filing-where")).toContainText("Lumen Studio");
      await picture(page, `desktop-main-${width}.png`);
      await expectNoProjectChoice(page);
      await expectNoErrors(page);
      expect(await unstubbedCommands(page)).toEqual([]);
    });

    test(`All stats page has no project filter at ${width}px`, async ({ page }) => {
      const stats = await openAllStats(page);
      await picture(page, `desktop-stats-${width}.png`);
      await expect(stats.locator(".tv-project-button")).toHaveCount(0);
      await expectNoErrors(page);
      expect(await unstubbedCommands(page)).toEqual([]);
    });

    test(`settings make a new project at ${width}px`, async ({ page }) => {
      const projects = await openProjectsSettings(page);
      await picture(page, `desktop-settings-${width}.png`);
      await expect(projects.getByRole("button", { name: "New project…" })).toBeVisible();
      await expectNoErrors(page);
      expect(await unstubbedCommands(page)).toEqual([]);
    });
  });
}

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  test.describe(`web at ${width}px`, () => {
    let unanswered: string[] = [];

    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height });
      unanswered = await signInWeb(page);
      await page.goto("/");
    });

    test(`main screen reads the whole day without asking for a project at ${width}px`, async ({ page }) => {
      await expectTodayRows(page);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Lumen Studio");
      await picture(page, `web-main-${width}.png`);
      await expectNoProjectChoice(page);
      await expectNoErrors(page);
      expect(unanswered).toEqual([]);
    });

    test(`All stats page has no project filter at ${width}px`, async ({ page }) => {
      const stats = await openAllStats(page);
      await picture(page, `web-stats-${width}.png`);
      await expect(stats.locator(".tv-project-button")).toHaveCount(0);
      await expectNoErrors(page);
      expect(unanswered).toEqual([]);
    });

    test(`settings make a new project at ${width}px`, async ({ page }) => {
      const projects = await openProjectsSettings(page);
      await picture(page, `web-settings-${width}.png`);
      await expect(projects.getByRole("button", { name: "New project…" })).toBeVisible();
      await expectNoErrors(page);
      expect(unanswered).toEqual([]);
    });
  });
}
