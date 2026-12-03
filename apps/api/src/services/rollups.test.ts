import { format } from "node:util";

import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import type { AuthenticatedSubject } from "../auth.js";
import type {
  AgentIntervalRecord,
  AgentRepository,
  AppTotalRecord,
  LeaderboardRowRecord,
  MemberProjectTotalRecord,
  PresenceIntervalRecord,
  ProjectTotalRecord,
  ReportLookupRecord,
  ReportQuery,
  ReportRepository,
  RollupCoverage,
  SessionIntervalRecord,
  SiteTotalRecord,
  UserDailyRollupRecord,
  UserDailyRollupRepository,
} from "../repositories.js";
import { createReportService } from "./reports.js";
import { isSpentDay, planRollupRange, rollupWindow } from "./rollup-ranges.js";
import { FOLD_MAX_DAYS, createRollupService, foldAfterUpload, foldDay, foldableDays, type RollupService } from "./rollups.js";
import { DAY_MS, RETENTION_DAYS, utcDayStart, utcDaysBetween } from "./utc-days.js";

const ids = {
  organization: "0e59dfd6-3d1f-4795-9420-3ab65f0df843",
  user: "e1c7e513-b094-4d4c-ae55-21790ae019a4",
  otherUser: "f1c7e513-b094-4d4c-ae55-21790ae019a4",
  project: "a1c7e513-b094-4d4c-ae55-21790ae019a4",
};
const subject: AuthenticatedSubject = { organizationId: ids.organization, userId: ids.user, role: "member" };

/** 2026-08-05 is a Wednesday; every fixture below is anchored to it. */
const at = (dayOffset: number, hour: number, minute = 0): Date =>
  new Date(Date.UTC(2026, 7, 5 + dayOffset, hour, minute));
const day = (dayOffset: number): Date => new Date(Date.UTC(2026, 7, 5 + dayOffset));

const presence = (userId: string, name: string, start: Date, end: Date): PresenceIntervalRecord =>
  ({ user: { id: userId, name }, startedAt: start, endedAt: end });

const agentInterval = (
  userId: string,
  name: string,
  start: Date,
  end: Date,
  overrides: Partial<AgentIntervalRecord> = {},
): AgentIntervalRecord => ({
  sessionId: `s-${userId}-${start.toISOString()}`,
  user: { id: userId, name },
  source: "claude_code",
  model: null,
  cwd: null,
  projectId: ids.project,
  agentId: null,
  agentRepoRoot: null,
  agentRepoKey: null,
  externalSessionId: `s-${userId}-${start.toISOString()}-runtime-id`,
  startedAt: start,
  endedAt: end,
  ...overrides,
} as AgentIntervalRecord);

/** Reads bounded the way the real repository bounds them: overlap, not containment. */
class Reports implements Partial<ReportRepository> {
  public presenceIntervals: PresenceIntervalRecord[] = [];
  public agentIntervals: AgentIntervalRecord[] = [];
  public sessionIntervals: SessionIntervalRecord[] = [];
  public leaderboardRows: LeaderboardRowRecord[] = [];
  public roster: ReportLookupRecord[] = [];
  public presenceReads: ReportQuery[] = [];
  public agentReads: ReportQuery[] = [];
  public failMembers = false;

  public async readPresenceIntervals(_subject: AuthenticatedSubject, query: ReportQuery): Promise<PresenceIntervalRecord[]> {
    this.presenceReads.push(query);
    return this.presenceIntervals
      .filter((row) => matchesUser(row.user.id, query) && overlaps(row.startedAt, row.endedAt, query));
  }
  public async readAgentIntervals(_subject: AuthenticatedSubject, query: ReportQuery): Promise<AgentIntervalRecord[]> {
    this.agentReads.push(query);
    return this.agentIntervals
      .filter((row) => matchesUser(row.user.id, query) && overlaps(row.startedAt, row.endedAt, query));
  }
  /**
   * The commit stamp the fold's re-check asks about. Null until the test plays
   * an upload: every fold before one holds no evidence the probe could name.
   */
  public newestEvidenceReceivedAt: Date | null = null;
  public async readNewestEvidenceReceivedAt(_subject: AuthenticatedSubject, _query: ReportQuery): Promise<Date | null> {
    return this.newestEvidenceReceivedAt;
  }
  public async readSessionIntervals(_subject: AuthenticatedSubject, query: ReportQuery): Promise<SessionIntervalRecord[]> {
    return this.sessionIntervals
      .filter((row) => matchesUser(row.user.id, query) && overlaps(row.startedAt, row.stoppedAt, query));
  }
  public async readLeaderboardForOrganization(): Promise<LeaderboardRowRecord[]> {
    return this.leaderboardRows;
  }
  public async readMembersForOrganization(): Promise<ReportLookupRecord[]> {
    if (this.failMembers) throw new Error("roster read failed");
    return this.roster;
  }
  public async readMedianSessionSeconds(): Promise<number | null> {
    return null;
  }
  public async findProjectForOrganization(_subject: AuthenticatedSubject, projectId: string): Promise<ReportLookupRecord | null> {
    return projectId === ids.project ? { id: ids.project, name: "Ledger" } : null;
  }
  public async readDefaultProject(): Promise<ReportLookupRecord | null> {
    return { id: ids.project, name: "Ledger" };
  }
  public async findUserForOrganization(_subject: AuthenticatedSubject, userId: string): Promise<ReportLookupRecord | null> {
    return this.roster.find((member) => member.id === userId) ?? null;
  }
  public async readProjectTotalsForMember(): Promise<ProjectTotalRecord[]> {
    return [];
  }
  public async readProjectTotalsByMemberForOrganization(): Promise<MemberProjectTotalRecord[]> {
    return [];
  }
  public async readAppTotalsForMember(): Promise<AppTotalRecord[]> {
    return [];
  }
  public async readSiteTotalsForMember(): Promise<SiteTotalRecord[]> {
    return [];
  }
}

function overlaps(start: Date, end: Date, query: ReportQuery): boolean {
  if (query.from !== undefined && end.getTime() <= query.from.getTime()) return false;
  if (query.toExclusive !== undefined && start.getTime() >= query.toExclusive.getTime()) return false;
  return true;
}

/** The user predicate every interval read in the repository applies. */
function matchesUser(userId: string, query: ReportQuery): boolean {
  return query.userId === undefined || query.userId === userId;
}

class Rollups implements UserDailyRollupRepository {
  public rows: UserDailyRollupRecord[] = [];
  public readonly calls: string[] = [];
  public failWrite = false;
  public failLatestDay = false;

  public async readForRange(
    _subject: AuthenticatedSubject,
    from: Date,
    toExclusive: Date,
    userId?: string,
  ): Promise<UserDailyRollupRecord[]> {
    this.calls.push("read");
    return this.rows.filter((row) => row.day >= from && row.day < toExclusive
      && (userId === undefined || row.userId === userId));
  }
  public async coverage(): Promise<RollupCoverage | null> {
    if (this.failLatestDay) throw new Error("latest day read failed");
    const days = this.rows.map((row) => row.day.getTime()).sort((a, b) => a - b);
    const earliest = days[0];
    const latest = days[days.length - 1];
    if (earliest === undefined || latest === undefined) return null;
    return { earliest: new Date(earliest), latest: new Date(latest) };
  }
  public async firstUnfoldedDay(_subject: AuthenticatedSubject, from: Date, toExclusive: Date): Promise<Date | null> {
    const stored = new Set(this.rows.map((row) => row.day.getTime()));
    for (let at = from.getTime(); at < toExclusive.getTime(); at += DAY_MS) {
      if (!stored.has(at)) return new Date(at);
    }
    return null;
  }
  public async clearDays(_subject: AuthenticatedSubject, days: readonly Date[]): Promise<void> {
    this.calls.push("clear");
    const dropped = new Set(days.map((entry) => entry.getTime()));
    this.rows = this.rows.filter((row) => !dropped.has(row.day.getTime()));
  }
  public async writeDays(_subject: AuthenticatedSubject, rows: readonly UserDailyRollupRecord[]): Promise<void> {
    this.calls.push("write");
    if (this.failWrite) throw new Error("write failed");
    // Mirrors the conditional upsert: a stored row only yields to a fold that
    // read later than it did.
    for (const row of rows) {
      const index = this.rows.findIndex((stored) => stored.userId === row.userId && stored.day.getTime() === row.day.getTime());
      if (index === -1) {
        this.rows.push(row);
        continue;
      }
      if (this.rows[index]!.computedAt.getTime() < row.computedAt.getTime()) this.rows[index] = row;
    }
  }
}

/** Any read instant; the folds below never contend, so only the shape matters. */
const readAt = new Date(Date.UTC(2026, 7, 9));

/** A day already in the table, as an earlier fold would have left it. */
const storedDay = (on: Date, activeMs = 0): UserDailyRollupRecord => ({
  userId: ids.user,
  day: on,
  activeMs,
  agentMs: 0,
  concurrency0Ms: activeMs,
  concurrency1Ms: 0,
  concurrency2Ms: 0,
  concurrency3PlusMs: 0,
  awayMs: 0,
  computedAt: readAt,
});

const agents = { listForOrganization: async () => [], listByIds: async () => [] } as unknown as AgentRepository;

describe("utc days", () => {
  it("keeps only days that are already over, oldest first and each once", () => {
    const now = at(2, 9);
    expect(foldableDays([at(0, 23), at(0, 1), at(1, 12), at(2, 8)], now).map((entry) => entry.toISOString()))
      .toEqual([day(0).toISOString(), day(1).toISOString()]);
    // Today is still being written, so nothing in it is foldable.
    expect(foldableDays([at(2, 0), at(2, 23)], now)).toEqual([]);
  });

  it("floors to midnight UTC rather than to the local day", () => {
    expect(utcDayStart(at(0, 23, 59)).toISOString()).toBe(day(0).toISOString());
    expect(utcDayStart(at(1, 0)).toISOString()).toBe(day(1).toISOString());
  });

  it("names every day a moved instant crossed, whichever way it moved", () => {
    const names = (from: Date, to: Date): string[] => utcDaysBetween(from, to).map((entry) => entry.toISOString());

    // A move inside one day names that day and no other.
    expect(names(at(0, 1), at(0, 23))).toEqual([day(0).toISOString()]);
    // A move across a midnight names the day it left as well as the one it reached.
    expect(names(at(0, 23, 50), at(1, 0, 5))).toEqual([day(0).toISOString(), day(1).toISOString()]);
    // Every day in between, and the direction of the move does not matter.
    expect(names(at(2, 8), at(0, 9))).toEqual([day(0), day(1), day(2)].map((entry) => entry.toISOString()));
  });
});

describe("folding a day", () => {
  it("clips at midnight, so a span across it lands in both days and neither twice", () => {
    const overnight = [presence(ids.user, "Alex", at(0, 22), at(1, 2))];
    const first = foldDay([{ id: ids.user }], overnight, [], day(0), readAt);
    const second = foldDay([{ id: ids.user }], overnight, [], day(1), readAt);

    expect(first[0]?.activeMs).toBe(2 * 60 * 60 * 1_000);
    expect(second[0]?.activeMs).toBe(2 * 60 * 60 * 1_000);
    // Four hours of presence, split exactly - never rounded into each day.
    expect(first[0]!.activeMs + second[0]!.activeMs).toBe(4 * 60 * 60 * 1_000);
  });

  it("writes a row for every member, so a quiet day is folded rather than absent", () => {
    const rows = foldDay(
      [{ id: ids.user }, { id: ids.otherUser }],
      [presence(ids.user, "Alex", at(0, 9), at(0, 10))],
      [],
      day(0),
      readAt,
    );

    expect(rows.map((entry) => entry.userId).sort()).toEqual([ids.user, ids.otherUser].sort());
    expect(rows.find((entry) => entry.userId === ids.otherUser)).toMatchObject({ activeMs: 0, agentMs: 0 });
  });

  it("keeps browser spans out of the stored split, the roster's own rule", () => {
    const [row] = foldDay(
      [{ id: ids.user }],
      [presence(ids.user, "Alex", at(0, 9), at(0, 11))],
      [agentInterval(ids.user, "Alex", at(0, 9), at(0, 11), { source: "browser" })],
      day(0),
      readAt,
    );

    // A tab is attention, not an agent: the two hours stay unassisted.
    expect(row).toMatchObject({ agentMs: 0, concurrency0Ms: 2 * 60 * 60 * 1_000, concurrency1Ms: 0 });
  });

  it("stores a split that adds back to the active time it partitions", () => {
    const [row] = foldDay(
      [{ id: ids.user }],
      [presence(ids.user, "Alex", at(0, 9), at(0, 12))],
      [
        agentInterval(ids.user, "Alex", at(0, 9), at(0, 10)),
        agentInterval(ids.user, "Alex", at(0, 9), at(0, 11)),
        agentInterval(ids.user, "Alex", at(0, 13), at(0, 14)),
      ],
      day(0),
      readAt,
    );

    // The check constraint the migration carries, asserted where it is produced.
    expect(row!.concurrency0Ms + row!.concurrency1Ms + row!.concurrency2Ms + row!.concurrency3PlusMs)
      .toBe(row!.activeMs);
    // An agent that ran while nobody was at the keyboard is away time, not active.
    expect(row!.awayMs).toBe(60 * 60 * 1_000);
  });
});

describe("folding after an upload", () => {
  it("keeps a failed query's values out of its log", async () => {
    const sentValue = "Acme merger review";
    const failure = new DrizzleQueryError('insert into "user_daily_rollups" ("project_name") values ($1)', [sentValue], new Error("failed"));
    const refuse = async (): Promise<never> => {
      throw failure;
    };
    const rollups: RollupService = { refresh: refuse, backfill: refuse, fillForward: refuse, refold: refuse };
    const logError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await foldAfterUpload(rollups)(subject, [new Date("2026-08-06T14:00:00.000Z")]);

    const logged = logError.mock.calls.map((call) => format(...call)).join("\n");
    logError.mockRestore();
    expect(logged).toContain("daily rollup refresh failed");
    expect(logged).not.toContain(sentValue);
  });
});

describe("maintaining the fold", () => {
  it("clears the days before it reads anything, so a failed fold leaves them unfolded rather than wrong", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.presenceIntervals = [presence(ids.user, "Alex", at(0, 9), at(0, 10))];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(1, 9) });

    await service.refresh(subject, [at(0, 9)]);
    // One clear, over exactly the days about to be folded.
    expect(rollups.calls).toEqual(["clear", "write"]);
    expect(rollups.rows).toHaveLength(1);

    // A day that now reads differently, with the write failing on the way back.
    reports.presenceIntervals = [presence(ids.user, "Alex", at(0, 9), at(0, 12))];
    rollups.failWrite = true;
    await expect(service.refresh(subject, [at(0, 9)])).rejects.toThrow("write failed");

    // The stale row is gone rather than standing over rows it no longer matches.
    expect(rollups.rows).toEqual([]);
  });

  const spans = (reads: ReportQuery[]): (string | undefined)[][] =>
    reads.map((read) => [read.from?.toISOString(), read.toExclusive?.toISOString()]);

  it("reads one interval span per contiguous run of days, not one across the gaps between them", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    // Coverage already runs day 0 through day 20.
    rollups.rows = Array.from({ length: 21 }, (_, index) => storedDay(day(index)));
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(30, 9) });

    // A late upload lands inside covered history, well below the frontier. That
    // day is refolded where it falls and the frontier advances, and the
    // eighteen days between the two are not fetched only to be thrown away.
    await service.refresh(subject, [at(2, 12)]);

    const expected = [
      [day(2).toISOString(), day(3).toISOString()],
      [day(21).toISOString(), day(30).toISOString()],
    ];
    expect(spans(reports.presenceReads)).toEqual(expected);
    expect(spans(reports.agentReads)).toEqual(expected);
  });

  it("leaves a named day below coverage live rather than folding a hole in behind it", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(20))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(30, 9) });

    // The catch-up shape: a desktop back from a long outage uploads two stale
    // instants from well below where coverage starts. Folding them would drag
    // the earliest stored day down to day 0 and leave days 1 to 19 as a hole no
    // later refresh ever fills, because the window only grows upward.
    await service.refresh(subject, [at(0, 12), at(1, 12)]);

    expect(spans(reports.presenceReads)).toEqual([[day(21).toISOString(), day(30).toISOString()]]);
    const stored = rollups.rows.map((row) => row.day.getTime()).sort((a, b) => a - b);
    // Contiguous, and still anchored where it was: those two days read live.
    expect(stored[0]).toBe(day(20).getTime());
    for (let index = 1; index < stored.length; index += 1) {
      expect(stored[index]! - stored[index - 1]!).toBe(DAY_MS);
    }
  });

  /**
   * A named day the refresh cleared and then declined to fold is a hole, not a
   * deferral: the frontier window only ever fills upward, so nothing below it is
   * ever looked at again. Capping the named days therefore ate coverage.
   */
  it("refolds every day one upload names, so no day is cleared without being rebuilt", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    // Coverage already reaches yesterday, so the frontier window contributes
    // nothing and every day folded here is one the upload named.
    rollups.rows = Array.from({ length: 40 }, (_, index) => storedDay(day(index)));
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(40, 9) });

    // A backlog naming forty finished days, more than the old cap of thirty-one.
    await service.refresh(subject, Array.from({ length: 40 }, (_, index) => at(index, 12)));

    // Every one of them has rows again, and coverage still has no gap in it.
    expect(rollups.rows.map((row) => row.day.getTime()).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 40 }, (_, index) => day(index).getTime()));
    // Lifting the cap does not cost forty reads: adjacent days share a run, so
    // the forty are two reads of at most a month apiece.
    expect(reports.presenceReads).toHaveLength(2);
  });

  /**
   * The bottom edge. Reading coverage after the clear measured the named day
   * against a floor that very clear had just moved up past it, so a late upload
   * evicted the earliest stored day and no refresh ever put it back.
   */
  it("refolds a named day at the bottom of coverage rather than evicting it", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.presenceIntervals = [presence(ids.user, "Alex", at(1, 9), at(1, 11))];
    const rollups = new Rollups();
    // Coverage runs day 1 through day 5, and the upload lands in its first day.
    rollups.rows = Array.from({ length: 5 }, (_, index) => storedDay(day(index + 1)));
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(6, 9) });

    await service.refresh(subject, [at(1, 12)]);

    const stored = rollups.rows.map((row) => row.day.getTime()).sort((a, b) => a - b);
    expect(stored).toEqual(Array.from({ length: 5 }, (_, index) => day(index + 1).getTime()));
    // And it was refolded rather than merely left alone: the day carries the
    // two hours this upload's rows put in it.
    expect(rollups.rows.find((row) => row.day.getTime() === day(1).getTime())?.activeMs)
      .toBe(2 * 60 * 60 * 1_000);
  });

  /**
   * The frontier only ever moves forward, so folding a named day above the
   * window would put `latestDay` past a stretch this refresh could not reach,
   * and no later upload would ever come back for it.
   */
  it("defers a named day above the window rather than stranding the days below it", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(0))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(100, 9) });

    await service.refresh(subject, [at(55, 12)]);

    const folded = (): number[] => [...new Set(rollups.rows.map((row) => row.day.getTime()))].sort((a, b) => a - b);
    // Day 55 is not folded, and coverage runs unbroken from where it started to
    // the day the window reached.
    expect(folded()).toEqual(
      Array.from({ length: FOLD_MAX_DAYS + 1 }, (_, index) => day(index).getTime()),
    );

    // It is deferred, not dropped: the next refresh carries the frontier over it.
    await service.refresh(subject, []);

    expect(folded()).toContain(day(55).getTime());
    expect(folded()).toEqual(
      Array.from({ length: 2 * FOLD_MAX_DAYS + 1 }, (_, index) => day(index).getTime()),
    );
  });

  it("starts coverage at the oldest finished day a first upload names, not at yesterday alone", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(10, 9) });

    await service.refresh(subject, [at(0, 12), at(1, 12), at(8, 12)]);

    // Days 2 to 7 would be a permanent hole if the bootstrap folded only the
    // days named plus yesterday, because the frontier never comes back down.
    expect([...new Set(rollups.rows.map((row) => row.day.getTime()))].sort((a, b) => a - b))
      .toEqual(Array.from({ length: 10 }, (_, index) => day(index).getTime()));
  });

  /**
   * `computedAt` decides which of two folds of one day the stored row keeps:
   * the upsert yields only to a larger stamp. Taking it before the reads made
   * it the instant the read was issued, which orders two overlapping folds by
   * who started rather than by who saw more.
   */
  it("keeps the fold whose reads returned later, whichever of the two was issued first", async () => {
    // One tick shared by both folds, so the stamps fall in the order the calls
    // to it did. Seconds apart, inside the same UTC day the fold is about.
    let tick = 0;
    const clock = (): Date => new Date(at(1, 9).getTime() + (tick += 1) * 1_000);
    const rollups = new Rollups();

    const slow = new Reports();
    slow.roster = [{ id: ids.user, name: "Alex" }];
    // The truer picture: this fold's read sees three hours where the other saw one.
    slow.presenceIntervals = [presence(ids.user, "Alex", at(0, 9), at(0, 12))];
    let release = (): void => {};
    let issued = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const hasIssued = new Promise<void>((resolve) => { issued = resolve; });
    const read = slow.readPresenceIntervals.bind(slow);
    slow.readPresenceIntervals = async (forSubject, query): Promise<PresenceIntervalRecord[]> => {
      issued();
      await held;
      return read(forSubject, query);
    };

    const prompt = new Reports();
    prompt.roster = [{ id: ids.user, name: "Alex" }];
    prompt.presenceIntervals = [presence(ids.user, "Alex", at(0, 9), at(0, 10))];

    const first = createRollupService({ reports: slow as unknown as ReportRepository, rollups, now: clock });
    const second = createRollupService({ reports: prompt as unknown as ReportRepository, rollups, now: clock });

    // The slow fold issues its read first; the prompt one then runs start to
    // finish; only afterwards does the slow read return.
    const pending = first.refresh(subject, [at(0, 9)]);
    await hasIssued;
    await second.refresh(subject, [at(0, 9)]);
    release();
    await pending;

    expect(rollups.rows.find((row) => row.day.getTime() === day(0).getTime())?.activeMs)
      .toBe(3 * 60 * 60 * 1_000);
  });

  /**
   * An instant inside the upload tolerance but well back in history is still
   * legitimate evidence, and anchoring a fresh table at the day it names leaves
   * the fill climbing a month a refresh to reach yesterday - at a year back
   * that is a dozen uploads of pure catch-up, and further back it never
   * arrives at all.
   */
  it("anchors a first fold at the window's own reach when the oldest day named is far older", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(10, 9) });

    await service.refresh(subject, [at(-400, 12)]);

    // The window ending yesterday, not the year-old day the upload named.
    const stored = [...new Set(rollups.rows.map((row) => row.day.getTime()))].sort((a, b) => a - b);
    expect(stored).toEqual(
      Array.from({ length: FOLD_MAX_DAYS }, (_, index) => day(9 - FOLD_MAX_DAYS + 1 + index).getTime()),
    );
    // And it read that window alone: the history below it stays live, which is
    // what the retention change's scheduled fold backfills.
    expect(spans(reports.presenceReads)).toEqual([[day(9 - FOLD_MAX_DAYS + 1).toISOString(), day(10).toISOString()]]);
  });

  /**
   * The review's sequence: a day folded while a session was still running is
   * short by whatever that session went on to claim of it, so the day has to be
   * folded again once the session's end has moved past its midnight.
   */
  it("refolds a day to its whole share once a running session's end moves past that midnight", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.presenceIntervals = [presence(ids.user, "Alex", at(0, 22), at(1, 2))];
    // Still open, so the read ends it at its last event - ten minutes short of midnight.
    reports.agentIntervals = [agentInterval(ids.user, "Alex", at(0, 22), at(0, 23, 50))];
    const rollups = new Rollups();
    let current = at(1, 0, 1);
    const service = createRollupService({
      reports: reports as unknown as ReportRepository,
      rollups,
      now: () => current,
    });
    const storedAgentMs = (): number | undefined =>
      rollups.rows.find((row) => row.day.getTime() === day(0).getTime())?.agentMs;

    await service.refresh(subject, [day(0)]);
    expect(storedAgentMs()).toBe(110 * 60 * 1_000);

    // The session reports again after midnight, so its known end crosses into
    // the next day and day 0 is owed the full two hours it was open for.
    reports.agentIntervals = [agentInterval(ids.user, "Alex", at(0, 22), at(1, 0, 5))];
    current = at(1, 0, 6);
    await service.refresh(subject, [day(0)]);

    expect(storedAgentMs()).toBe(2 * 60 * 60 * 1_000);
  });

  /**
   * The roster read used to be started before the run loop and awaited after
   * it, so for the whole loop it was a promise nothing was watching: a
   * rejection there was an unhandled rejection, which Node answers by killing
   * the process rather than by failing the fold.
   */
  it("reads the roster before any intervals, so its failure is a failed fold rather than a loose rejection", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.failMembers = true;
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(0), 60_000)];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(1, 9) });

    await expect(service.refresh(subject, [at(0, 9)])).rejects.toThrow("roster read failed");

    // No interval read was ever issued, so there is nothing for the roster's
    // rejection to race and nothing left in flight when the fold gives up.
    expect(reports.presenceReads).toEqual([]);
    expect(reports.agentReads).toEqual([]);
    // And the clear still went first, so the day is unfolded rather than stale.
    expect(rollups.calls).toEqual(["clear"]);
    expect(rollups.rows).toEqual([]);
  });

  /**
   * The coverage read is the one lookup that runs ahead of the clear, so its
   * failure has to drop the days the upload named by hand. A transient statement
   * failure hits one query and not the next, and the upload it followed has
   * already committed.
   */
  it("clears the days the upload named when the coverage read fails, and still rejects", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(0), 60_000)];
    rollups.failLatestDay = true;
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(1, 9) });

    await expect(service.refresh(subject, [at(0, 9)])).rejects.toThrow("latest day read failed");

    // Day 0 reads live now, rather than standing on numbers measured before the
    // rows this upload just committed existed.
    expect(rollups.calls).toEqual(["clear"]);
    expect(rollups.rows).toEqual([]);
  });

  it("fills forward to yesterday, so a quiet weekend folds as zeros rather than staying live", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.presenceIntervals = [
      presence(ids.user, "Alex", at(0, 9), at(0, 10)),
      presence(ids.user, "Alex", at(3, 9), at(3, 10)),
    ];
    const rollups = new Rollups();
    let current = at(1, 9);
    const service = createRollupService({
      reports: reports as unknown as ReportRepository,
      rollups,
      now: () => current,
    });
    const storedDays = (): string[] => rollups.rows.map((row) => row.day.toISOString()).sort();

    // Friday's upload bootstraps on Friday, which is yesterday as it runs.
    await service.refresh(subject, [at(0, 9)]);
    expect(storedDays()).toEqual([day(0).toISOString()]);

    // Monday's upload names Monday alone, and the quiet weekend between gets
    // its all-zero rows rather than staying a live span for good.
    current = at(4, 9);
    await service.refresh(subject, [at(3, 9)]);
    expect(storedDays()).toEqual([day(0), day(1), day(2), day(3)].map((entry) => entry.toISOString()));
    expect(rollups.rows.find((row) => row.day.getTime() === day(1).getTime()))
      .toMatchObject({ activeMs: 0, agentMs: 0 });
    expect(rollups.rows.find((row) => row.day.getTime() === day(3).getTime())?.activeMs)
      .toBe(60 * 60 * 1_000);
  });

  /**
   * A table left far behind must not hand one upload the whole gap: the read
   * that would close it is exactly the raw-interval read this cache exists to
   * retire, and running it here would only relocate the cost onto ingest.
   */
  it("catches up by at most a month per refresh, reading no wider span than that", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(0))];
    // A year on from the only day the table holds.
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(365, 9) });

    await service.refresh(subject, []);

    const folded = rollups.rows.map((row) => row.day.getTime()).sort((a, b) => a - b);
    // The day already held, plus a month of catch-up straight after it: the
    // leading edge moves forward and the gap behind it shrinks each time.
    expect(folded).toHaveLength(FOLD_MAX_DAYS + 1);
    expect(folded[folded.length - 1]).toBe(day(FOLD_MAX_DAYS).getTime());
    // And the read that folded them is bounded by that same month, so no single
    // query drags a year of raw intervals through the upload's request.
    expect(reports.presenceReads).toHaveLength(1);
    expect(reports.presenceReads[0]?.from?.toISOString()).toBe(day(1).toISOString());
    expect(reports.presenceReads[0]?.toExclusive?.toISOString()).toBe(day(1 + FOLD_MAX_DAYS).toISOString());
    const widths = reports.presenceReads.map((read) => (read.toExclusive!.getTime() - read.from!.getTime()) / DAY_MS);
    expect(widths.every((width) => width <= FOLD_MAX_DAYS)).toBe(true);
  });

  it("gives each day of a run only the intervals that day touches, without changing what it measures", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    // One span across the midnight inside the run, and one wholly inside day 1.
    reports.presenceIntervals = [
      presence(ids.user, "Alex", at(0, 22), at(1, 2)),
      presence(ids.user, "Alex", at(1, 9), at(1, 10)),
    ];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(2, 9) });

    await service.refresh(subject, [at(0, 12), at(1, 12)]);

    const activeMs = (offset: number): number | undefined =>
      rollups.rows.find((row) => row.day.getTime() === day(offset).getTime())?.activeMs;
    // Day 0 keeps its two hours of the overnight span and day 1 the other two
    // plus its own hour - exactly what folding from the run's whole arrays
    // gives, because the clipping to [day, day + 1) is unchanged.
    expect(activeMs(0)).toBe(2 * 60 * 60 * 1_000);
    expect(activeMs(1)).toBe(3 * 60 * 60 * 1_000);
  });

  /**
   * The bootstrap. A workspace whose members sit near UTC, work inside one UTC
   * day and upload promptly never hands `refresh` an instant from a finished
   * day, so a fold that only ever wrote the days it was named would leave the
   * table empty for good and the feature would never engage at all.
   */
  it("folds yesterday on an upload that names no finished day, and never today", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.presenceIntervals = [
      presence(ids.user, "Alex", at(-1, 9), at(-1, 10)),
      presence(ids.user, "Alex", at(0, 9), at(0, 11)),
    ];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(0, 12) });

    await service.refresh(subject, [at(0, 9)]);

    expect(rollups.rows.map((row) => row.day.toISOString())).toEqual([day(-1).toISOString()]);
    expect(rollups.rows[0]?.activeMs).toBe(60 * 60 * 1_000);

    // The next upload of the same day has nothing left to do, and pays only the
    // one indexed lookup that tells it so.
    rollups.calls.length = 0;
    await service.refresh(subject, [at(0, 11)]);

    expect(rollups.calls).toEqual([]);
    expect(rollups.rows.map((row) => row.day.toISOString())).toEqual([day(-1).toISOString()]);
  });
});

describe("extending the fold downward", () => {
  it("folds below where coverage starts, stopping at the floor it is given", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(10)), storedDay(day(11))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.backfill(subject, day(7), 10);

    expect(outcome.folded.map((entry) => entry.toISOString()))
      .toEqual([day(7), day(8), day(9)].map((entry) => entry.toISOString()));
    // One contiguous stretch still, which is what the frontier depends on.
    const stored = rollups.rows.map((row) => row.day.getTime()).sort((a, b) => a - b);
    for (let index = 1; index < stored.length; index += 1) {
      expect(stored[index]! - stored[index - 1]!).toBe(DAY_MS);
    }
  });

  it("folds at most the days it is allowed, leaving the rest for a later pass", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(10))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.backfill(subject, day(0), 3);

    expect(outcome.folded.map((entry) => entry.toISOString()))
      .toEqual([day(7), day(8), day(9)].map((entry) => entry.toISOString()));
  });

  it("refuses to bootstrap, because there is no run to extend", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.backfill(subject, day(0), 10);

    expect(outcome).toEqual({ folded: [] });
    expect(rollups.rows).toEqual([]);
    expect(reports.presenceReads).toEqual([]);
  });

  it("does nothing when coverage already reaches the floor", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(5))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.backfill(subject, day(5), 10);

    expect(outcome.folded).toEqual([]);
    expect(reports.presenceReads).toEqual([]);
  });
});

describe("extending the fold upward", () => {
  it("folds toward the bound it is given, stopping just below it", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(0)), storedDay(day(1))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.fillForward(subject, day(5), 10);

    expect(outcome.folded.map((entry) => entry.toISOString()))
      .toEqual([day(2), day(3), day(4)].map((entry) => entry.toISOString()));
    // One contiguous stretch still, which is what the frontier depends on.
    const stored = rollups.rows.map((row) => row.day.getTime()).sort((a, b) => a - b);
    for (let index = 1; index < stored.length; index += 1) {
      expect(stored[index]! - stored[index - 1]!).toBe(DAY_MS);
    }
  });

  it("folds at most the days it is allowed, leaving the rest for a later pass", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(0))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.fillForward(subject, day(5), 2);

    expect(outcome.folded.map((entry) => entry.toISOString()))
      .toEqual([day(1), day(2)].map((entry) => entry.toISOString()));
  });

  it("refuses to bootstrap, because there is no run to extend", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.fillForward(subject, day(5), 10);

    expect(outcome).toEqual({ folded: [] });
    expect(rollups.rows).toEqual([]);
    expect(reports.presenceReads).toEqual([]);
  });

  it("does nothing when coverage already reaches the bound", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(5))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(12, 9) });

    const outcome = await service.fillForward(subject, day(5), 10);

    expect(outcome.folded).toEqual([]);
    expect(reports.presenceReads).toEqual([]);
  });
});

describe("rebuilding a day the sweep suspects", () => {
  /**
   * The race the sweep's refold exists for. The backfill read its snapshot
   * before a late upload committed evidence for a day it was folding, so the
   * row it wrote is missing hours that are stored by the time anyone looks.
   * Once coverage has moved past the day nothing names it again, so the
   * re-read is the whole difference between a late upload being folded late
   * and its evidence being lost from the stored row for good.
   */
  it("replaces a row built from a snapshot that predates a late upload's evidence", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    // The backfill's snapshot: nothing for the day it is about to fold.
    reports.presenceIntervals = [];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(-5)), storedDay(day(-1))];
    let atNow = at(0, 12);
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => atNow });

    await service.backfill(subject, day(-10), 5);

    // The row the sweep just wrote: measured before the upload committed.
    const stale = rollups.rows.find((row) => row.day.getTime() === day(-7).getTime());
    expect(stale?.activeMs).toBe(0);

    // The upload commits evidence for that day, after the snapshot.
    reports.presenceIntervals = [presence(ids.user, "Alex", at(-7, 9), at(-7, 11))];

    atNow = at(0, 13);
    await service.refold(subject, [day(-7)]);

    const refolded = rollups.rows.find((row) => row.day.getTime() === day(-7).getTime());
    expect(refolded?.activeMs).toBe(2 * 60 * 60 * 1_000);
  });

  /**
   * The straddle the write-time re-check exists for. The refold's interval read
   * snapshots a day empty and is slow; an upload commits evidence for that day
   * while the read is in flight, and its refresh folds the day correctly and
   * writes it. When the slow read then returns and stamps a later `computedAt`,
   * the conditional upsert would let its snapshot-stale row overwrite the
   * correct one - and once coverage has moved past the day, nothing names it
   * again, so the undercount would be permanent. The probe is what makes the
   * refold re-read rather than return its stale snapshot.
   */
  it("re-reads a run that lost a late commit, so the stale snapshot never wins the upsert", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    // The backfill has committed rows for day -3 and the days around it, so
    // day -3 is inside coverage and the upload's own refresh will fold it.
    rollups.rows = [storedDay(day(-5)), storedDay(day(-4)), storedDay(day(-3)), storedDay(day(-2)), storedDay(day(-1))];
    let atNow = at(0, 12);
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => atNow });

    // The refold's presence read takes its snapshot where the real one does,
    // when the query starts, and returns only after the upload below is done.
    let release = (): void => {};
    let issued = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const hasIssued = new Promise<void>((resolve) => { issued = resolve; });
    const read = reports.readPresenceIntervals.bind(reports);
    let holding = true;
    reports.readPresenceIntervals = async (forSubject, query): Promise<PresenceIntervalRecord[]> => {
      if (!holding) return read(forSubject, query);
      holding = false;
      const snapshot = await read(forSubject, query);
      issued();
      await held;
      return snapshot;
    };

    const pending = service.refold(subject, [day(-3)]);
    await hasIssued;

    // The upload commits two hours for day -3, stamped after the refold's read
    // was issued, and its refresh folds the day itself.
    reports.presenceIntervals = [presence(ids.user, "Alex", at(-3, 9), at(-3, 11))];
    reports.newestEvidenceReceivedAt = at(0, 12, 30);
    atNow = at(0, 13);
    await service.refresh(subject, [at(-3, 12)]);

    // The slow read returns from its pre-upload snapshot, under a clock later
    // than the one the refresh folded with.
    atNow = at(0, 14);
    release();
    await pending;

    const stored = rollups.rows.find((row) => row.day.getTime() === day(-3).getTime());
    expect(stored?.activeMs).toBe(2 * 60 * 60 * 1_000);
  });
});

describe("the retention cutoff as a floor under a named day", () => {
  /**
   * The ingest and the fold have to name the same day, or there is a band where
   * evidence is accepted, stored, never folded, and then swept - an undercount
   * on a day whose stale row the report path spends in preference to reading
   * live. The sweep stops a day below the cutoff, so the cutoff day still has
   * its segments and is the oldest day both bounds admit.
   */
  it("admits a day standing exactly on the cutoff", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    reports.presenceIntervals = [presence(ids.user, "Alex", at(-RETENTION_DAYS, 9), at(-RETENTION_DAYS, 11))];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(-200)), storedDay(day(-RETENTION_DAYS)), storedDay(day(-1))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(0, 12) });

    await service.refresh(subject, [at(-RETENTION_DAYS, 9)]);

    const cutoffDay = rollups.rows.find((row) => row.day.getTime() === day(-RETENTION_DAYS).getTime());
    expect(cutoffDay?.activeMs).toBe(2 * 60 * 60 * 1_000);
  });

  it("declines the day immediately below it", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    const rollups = new Rollups();
    rollups.rows = [
      storedDay(day(-200)),
      storedDay(day(-RETENTION_DAYS - 1), 3_600_000),
      storedDay(day(-1)),
    ];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(0, 12) });

    await service.refresh(subject, [at(-RETENTION_DAYS - 1, 9)]);

    const expired = rollups.rows.find((row) => row.day.getTime() === day(-RETENTION_DAYS - 1).getTime());
    expect(expired?.activeMs).toBe(3_600_000);
  });

  /**
   * The regression the sweep made possible. `backfill` drags `coverage.earliest`
   * down to the oldest evidence, which is exactly what widens the floor a named
   * day is measured against - so a day whose raw rows the sweep has already
   * deleted became eligible to be cleared and rebuilt from evidence that is no
   * longer there. Its correct stored row would be overwritten with zeros, and
   * the fresher `computedAt` makes the zeros win.
   */
  it("leaves an expired day's stored row alone when a late upload names it", async () => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }];
    // The rows behind the expired day are gone - the sweep deleted them.
    reports.presenceIntervals = [presence(ids.user, "Alex", at(-5, 9), at(-5, 11))];
    const rollups = new Rollups();
    rollups.rows = [storedDay(day(-200)), storedDay(day(-150), 3_600_000), storedDay(day(-1))];
    const service = createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => at(0, 12) });

    await service.refresh(subject, [at(-150, 9), at(-5, 9)]);

    const expired = rollups.rows.find((row) => row.day.getTime() === day(-150).getTime());
    expect(expired?.activeMs).toBe(3_600_000);
    // The day inside the window is still folded, so the floor declines only
    // what it has to.
    const recent = rollups.rows.find((row) => row.day.getTime() === day(-5).getTime());
    expect(recent?.activeMs).toBe(2 * 60 * 60 * 1_000);
    // And nothing read the expired day's evidence at all.
    expect(reports.presenceReads.map((query) => query.from?.toISOString()))
      .toEqual([day(-5).toISOString()]);
  });
});

describe("planning a range against the fold", () => {
  const now = at(3, 9);

  const liveBounds = (plan: { live: { from: Date | null; toExclusive: Date | null }[] }): (string | null)[][] =>
    plan.live.map((span) => [span.from?.toISOString() ?? null, span.toExclusive?.toISOString() ?? null]);

  it("never spends today, however the range is bounded", () => {
    const window = rollupWindow({ start: day(0).getTime(), end: at(3, 23).getTime() }, day(0).getTime(), now);
    expect(window.toExclusive.toISOString()).toBe(day(3).toISOString());
  });

  it("reads the partial day at each end live and spends the whole days between", () => {
    const range = { start: at(0, 9).getTime(), end: at(3, 5).getTime() };
    const window = rollupWindow(range, day(0).getTime(), now);
    const covered = new Set([day(1).getTime(), day(2).getTime()]);
    const plan = planRollupRange(range, window, covered);

    expect(plan.live.map((span) => [span.from?.toISOString(), span.toExclusive?.toISOString()])).toEqual([
      [at(0, 9).toISOString(), day(1).toISOString()],
      [day(3).toISOString(), at(3, 5).toISOString()],
    ]);
    expect(isSpentDay(day(1).getTime(), plan)).toBe(true);
    expect(isSpentDay(day(2).getTime(), plan)).toBe(true);
  });

  it("pushes a day the table is missing back into a live span rather than counting it as zero", () => {
    const range = { start: day(0).getTime(), end: day(3).getTime() };
    const window = rollupWindow(range, day(0).getTime(), now);
    const plan = planRollupRange(range, window, new Set([day(0).getTime(), day(2).getTime()]));

    expect(plan.live.map((span) => [span.from?.toISOString(), span.toExclusive?.toISOString()])).toEqual([
      [day(1).toISOString(), day(2).toISOString()],
    ]);
    expect(isSpentDay(day(1).getTime(), plan)).toBe(false);
    expect(isSpentDay(day(0).getTime(), plan)).toBe(true);
  });

  it("reads an all-time range live below the earliest day it holds, and today above it", () => {
    const plan = planRollupRange(
      { start: null, end: null },
      rollupWindow({ start: null, end: null }, day(1).getTime(), now),
      new Set([day(1).getTime(), day(2).getTime()]),
    );

    expect(plan.live.map((span) => [span.from?.toISOString() ?? null, span.toExclusive?.toISOString() ?? null])).toEqual([
      [null, day(1).toISOString()],
      [day(3).toISOString(), null],
    ]);
  });

  it("reads the whole range live when nothing is stored at all", () => {
    const range = { start: day(0).getTime(), end: day(3).getTime() };
    const plan = planRollupRange(range, rollupWindow(range, null, now), new Set());

    expect(liveBounds(plan)).toEqual([[day(0).toISOString(), day(3).toISOString()]]);
  });

  it("spends nothing for a range that sits inside one unfinished day", () => {
    const range = { start: at(3, 1).getTime(), end: at(3, 8).getTime() };
    const plan = planRollupRange(range, rollupWindow(range, day(0).getTime(), now), new Set());

    expect(plan.window.from.getTime()).toBe(plan.window.toExclusive.getTime());
    expect(liveBounds(plan)).toEqual([[at(3, 1).toISOString(), at(3, 8).toISOString()]]);
  });

  /**
   * The window's lower bound is the caller's own: `leaderboardFiltersSchema`
   * accepts a `from` with no `to`, and the range-length check only fires when
   * both are present, so a client can ask the board for a range starting in year
   * one. A planner that tested every day of that window against the covered set
   * burned a lookup and an allocation per day on every such request.
   */
  it("costs what the table holds rather than how wide the window is", () => {
    class CountingDays extends Set<number> {
      public lookups = 0;
      public has(value: number): boolean {
        this.lookups += 1;
        return super.has(value);
      }
    }

    // Eleven years of window, four stored days in it.
    const range = { start: day(-4_000).getTime(), end: at(3, 5).getTime() };
    const covered = new CountingDays([
      day(-4_000).getTime(),
      day(-3_999).getTime(),
      day(1).getTime(),
      day(2).getTime(),
    ]);
    const plan = planRollupRange(range, rollupWindow(range, null, now), covered);

    expect(liveBounds(plan)).toEqual([
      [day(-3_998).toISOString(), day(1).toISOString()],
      [day(3).toISOString(), at(3, 5).toISOString()],
    ]);
    expect(isSpentDay(day(-4_000).getTime(), plan)).toBe(true);
    expect(isSpentDay(day(1).getTime(), plan)).toBe(true);
    expect(isSpentDay(day(0).getTime(), plan)).toBe(false);
    // The four thousand days it does not hold are never asked about.
    expect(covered.lookups).toBeLessThanOrEqual(covered.size);
  });

  /**
   * A range holding no whole finished day collapses the window onto today's
   * midnight, which can sit outside the range on either side. The spans still
   * have to be the range and nothing more: anything wider is time the caller
   * never asked to measure, counted into the board.
   */
  describe("never names an instant outside the range it was given", () => {
    it("for a client west of UTC asking for its own local Today", () => {
      // The desktop sends local-midnight instants, so a UTC-5 client's Today is
      // 05:00 to 05:00 - a range whose start sits inside the current UTC day.
      const range = { start: at(3, 5).getTime(), end: at(4, 5).getTime() };
      const plan = planRollupRange(range, rollupWindow(range, day(0).getTime(), at(3, 14)), new Set());

      expect(liveBounds(plan)).toEqual([[at(3, 5).toISOString(), at(4, 5).toISOString()]]);
    });

    it("for a sub-day range inside a day that is already over", () => {
      const range = { start: at(1, 8).getTime(), end: at(1, 17).getTime() };
      const plan = planRollupRange(range, rollupWindow(range, day(0).getTime(), now), new Set());

      expect(liveBounds(plan)).toEqual([[at(1, 8).toISOString(), at(1, 17).toISOString()]]);
    });

    it("for an open start that ends before the earliest day the table holds", () => {
      const range = { start: null, end: at(-2, 12).getTime() };
      const plan = planRollupRange(range, rollupWindow(range, day(0).getTime(), now), new Set());

      expect(liveBounds(plan)).toEqual([[null, at(-2, 12).toISOString()]]);
    });
  });
});

describe("the board with and without the fold", () => {
  /** Three days of two people working, agents overlapping and crossing midnight. */
  const seed = (): Reports => {
    const reports = new Reports();
    reports.roster = [{ id: ids.user, name: "Alex" }, { id: ids.otherUser, name: "Sam" }];
    reports.presenceIntervals = [
      presence(ids.user, "Alex", at(0, 9), at(0, 17)),
      presence(ids.user, "Alex", at(1, 22), at(2, 2)),
      // Early on the unfinished day, before any range below starts: a span that
      // reaches back past a range's own start shows up here as extra minutes.
      presence(ids.user, "Alex", at(3, 0, 30), at(3, 1, 30)),
      presence(ids.user, "Alex", at(3, 8), at(3, 9, 30)),
      presence(ids.otherUser, "Sam", at(0, 13), at(0, 14)),
      presence(ids.otherUser, "Sam", at(2, 9), at(2, 18)),
    ];
    reports.agentIntervals = [
      agentInterval(ids.user, "Alex", at(0, 9), at(0, 12)),
      agentInterval(ids.user, "Alex", at(0, 10), at(0, 11)),
      agentInterval(ids.user, "Alex", at(1, 23), at(2, 4)),
      agentInterval(ids.otherUser, "Sam", at(2, 9), at(2, 12)),
      agentInterval(ids.otherUser, "Sam", at(2, 10), at(2, 20)),
      agentInterval(ids.user, "Alex", at(0, 20), at(0, 22), { source: "browser" }),
    ];
    return reports;
  };

  const now = at(3, 10);

  /**
   * The claim the whole table rests on: spending stored days changes how the
   * answer is assembled and nothing about the answer.
   */
  it.each([
    ["all time", {}],
    ["a bounded range whose ends fall mid-day", { fromAt: at(0, 10).toISOString(), toExclusiveAt: at(3, 9).toISOString() }],
    ["a range on whole day boundaries", { fromAt: day(0).toISOString(), toExclusiveAt: day(3).toISOString() }],
    ["a range inside the unfinished day", { fromAt: at(3, 0).toISOString(), toExclusiveAt: at(3, 10).toISOString() }],
    ["a range that starts before anything recorded", { fromAt: at(-4, 0).toISOString(), toExclusiveAt: at(3, 9).toISOString() }],
    // The two shapes that hold no whole finished day, so the window collapses
    // onto a midnight outside the range. Both have recorded time just outside
    // the range they ask for, so a span wider than the range is a wrong number
    // on the board rather than only a wrong bound in the planner.
    ["a sub-day range inside a day that is already over", { fromAt: at(1, 8).toISOString(), toExclusiveAt: at(1, 17).toISOString() }],
    ["a range starting mid-day inside the unfinished day", { fromAt: at(3, 2).toISOString(), toExclusiveAt: at(3, 10).toISOString() }],
  ])("answers %s the same either way", async (_label, filters) => {
    const live = createReportService({
      reports: seed() as unknown as ReportRepository,
      agents,
      now: () => now,
    });
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const folded = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });

    const before = await live.leaderboard(subject, filters);
    const after = await folded.leaderboard(subject, filters);

    expect(after.entries).toEqual(before.entries);
    expect(after.totalDurationSeconds).toBe(before.totalDurationSeconds);
  });

  it("stops reading whole days of intervals once they are folded", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    reports.agentReads.length = 0;
    reports.presenceReads.length = 0;

    await service.leaderboard(subject, { fromAt: day(0).toISOString(), toExclusiveAt: day(3).toISOString() });

    // Every day in that range is stored, so the board reads no intervals at
    // all - which is the compute this table exists to take off the report path.
    expect(reports.agentReads).toEqual([]);
    expect(reports.presenceReads).toEqual([]);
  });

  /**
   * The board and a member's own card measure the same person over the same
   * range, so they may not disagree - and once the sweep has deleted the raw
   * rows behind the folded days, a card that read live would find nothing there
   * and report zero while the board still answered in full from the fold.
   */
  it("answers a member's card from the fold, so it still matches their board row", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    // The sweep has been past: every folded day's raw evidence is gone.
    reports.presenceIntervals = reports.presenceIntervals.filter((row) => row.startedAt >= day(3));
    reports.agentIntervals = reports.agentIntervals.filter((row) => row.startedAt >= day(3));
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    const filters = { fromAt: day(0).toISOString(), toExclusiveAt: day(3).toISOString() };

    const board = await service.leaderboard(subject, filters);
    const card = await service.meStats(subject, { ...filters, userId: ids.user });

    const row = board.entries.find((entry) => entry.user.id === ids.user);
    expect(row?.activeSeconds).toBeGreaterThan(0);
    expect(card.activeSeconds).toBe(row?.activeSeconds);
    expect(card.agentSeconds).toBe(row?.agentSeconds);
    // One person's hours, not the workspace's: the stored read carries the same
    // user predicate the live reads carry.
    const other = board.entries.find((entry) => entry.user.id === ids.otherUser);
    expect(other?.activeSeconds).toBeGreaterThan(0);
    expect(card.activeSeconds).toBeLessThan((row?.activeSeconds ?? 0) + (other?.activeSeconds ?? 0));
    expect(card.concurrency.t0Seconds + card.concurrency.t1Seconds
      + card.concurrency.t2Seconds + card.concurrency.t3PlusSeconds).toBe(card.activeSeconds);
  });

  it("spends a member's stored days rather than measuring their whole range live", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    rollups.calls.length = 0;
    reports.presenceReads.length = 0;

    await service.meStats(subject, {
      fromAt: day(0).toISOString(),
      toExclusiveAt: day(3).toISOString(),
      userId: ids.user,
    });

    expect(rollups.calls).toContain("read");
    expect(reports.presenceReads).toHaveLength(1);
  });

  /**
   * The card reads presence and agent intervals once over its whole range for
   * the hourly series and the per-agent breakdown, and measures the live part
   * of its range by clipping those rows rather than reading them again. The
   * Today card polls this endpoint every sixty seconds and spends no stored day
   * at all, so a second read there would be the whole cost doubled.
   */
  it.each([
    ["a range whose every day is folded", { fromAt: () => day(0).toISOString(), toExclusiveAt: () => day(3).toISOString() }],
    ["a range inside the unfinished day, which spends nothing", { fromAt: () => at(3, 0).toISOString(), toExclusiveAt: () => at(3, 10).toISOString() }],
    ["an all-time range", {}],
  ])("reads each interval source once for %s", async (_label, bounds) => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    const filters = {
      ...(bounds.fromAt === undefined ? {} : { fromAt: bounds.fromAt() }),
      ...(bounds.toExclusiveAt === undefined ? {} : { toExclusiveAt: bounds.toExclusiveAt() }),
    };
    reports.presenceReads.length = 0;
    reports.agentReads.length = 0;

    const card = await service.meStats(subject, { ...filters, userId: ids.user });

    expect(reports.presenceReads).toHaveLength(1);
    expect(reports.agentReads).toHaveLength(1);
    // And the totals are still the board's, however the plan was assembled.
    const board = await service.leaderboard(subject, filters);
    const row = board.entries.find((entry) => entry.user.id === ids.user);
    expect(card.activeSeconds).toBe(row?.activeSeconds);
    expect(card.agentSeconds).toBe(row?.agentSeconds);
  });

  it("reads each interval source once for a project-scoped card, which spends nothing", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    reports.presenceReads.length = 0;
    reports.agentReads.length = 0;

    await service.meStats(subject, {
      scope: ids.project,
      fromAt: day(0).toISOString(),
      toExclusiveAt: day(3).toISOString(),
      userId: ids.user,
    });

    expect(reports.presenceReads).toHaveLength(1);
    expect(reports.agentReads).toHaveLength(1);
  });

  /**
   * The workspace view draws the board's rows, so past the sweep it has to
   * answer from the fold the way the board does, or its totals would drop
   * to the few hours the raw rows still hold.
   */
  it("answers the workspace from the fold, so its rows and totals match the board past the sweep", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    reports.presenceIntervals = reports.presenceIntervals.filter((row) => row.startedAt >= day(3));
    reports.agentIntervals = reports.agentIntervals.filter((row) => row.startedAt >= day(3));
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    const filters = { fromAt: day(0).toISOString(), toExclusiveAt: at(3, 10).toISOString() };

    const [workspace, board] = await Promise.all([service.workspace(subject, filters), service.leaderboard(subject, filters)]);

    expect(workspace.members.map(({ rank, user, activeSeconds, agentSeconds }) => ({ rank, userId: user.id, activeSeconds, agentSeconds })))
      .toEqual(board.entries.map(({ rank, user, activeSeconds, agentSeconds }) => ({ rank, userId: user.id, activeSeconds, agentSeconds })));
    expect(board.entries.every((entry) => entry.activeSeconds > 0)).toBe(true);
    expect(workspace.activeSeconds).toBe(board.entries.reduce((total, entry) => total + entry.activeSeconds, 0));
    expect(workspace.agentSeconds).toBe(board.entries.reduce((total, entry) => total + entry.agentSeconds, 0));
  });

  it("reads each interval source once for the workspace, however many members it measures", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    reports.presenceReads.length = 0;
    reports.agentReads.length = 0;

    await service.workspace(subject, { fromAt: day(0).toISOString(), toExclusiveAt: at(3, 10).toISOString() });

    expect(reports.presenceReads).toHaveLength(1);
    expect(reports.agentReads).toHaveLength(1);
  });

  it("falls back to reading live for a project-scoped range, which the fold cannot answer", async () => {
    const reports = seed();
    const rollups = new Rollups();
    await createRollupService({ reports: reports as unknown as ReportRepository, rollups, now: () => now })
      .refresh(subject, [at(0, 12), at(1, 12), at(2, 12)]);
    const service = createReportService({
      reports: reports as unknown as ReportRepository,
      agents,
      rollups,
      now: () => now,
    });
    reports.presenceReads.length = 0;

    await service.leaderboard(subject, { scope: ids.project, fromAt: day(0).toISOString(), toExclusiveAt: day(3).toISOString() });

    // Active time under a project scope is presence intersected with that
    // project's sessions, which a table holding one row per person per day
    // cannot state - so the whole range is read.
    expect(reports.presenceReads).toHaveLength(1);
    expect(reports.presenceReads[0]?.projectId).toBe(ids.project);
  });
});

describe("the day boundary the fold uses", () => {
  it("is a whole number of days wide", () => {
    expect(DAY_MS).toBe(24 * 60 * 60 * 1_000);
  });
});
