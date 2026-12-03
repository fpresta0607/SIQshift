import { format } from "node:util";

import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AccountStore } from "./auth.js";
import { createApp } from "./app.js";
import { parseEnv } from "./env.js";
import { loggableError } from "./errors.js";
import { createTestAuth } from "./test-tokens.js";

const USER_ID = "e1c7e513-b094-4d4c-ae55-21790ae019a4";
const WORKING_DIRECTORY = "C:\\Users\\someone\\clients\\acme-merger";
const COMMIT_SUBJECT = "draft the acme merger terms";
const FAILED_QUERY = 'insert into "agent_sessions" ("cwd", "subject") values ($1, $2)';

const config = parseEnv({
  DATABASE_URL: "postgres://siqshift:password@localhost:5432/siqshift",
  AUTH_BASE_URL: "https://auth.siqshift.test/neondb/auth",
  NODE_ENV: "test",
});

/** A failed insert as drizzle raises it: the driver's error as its cause, the sent values on both. */
function failedInsert(): DrizzleQueryError {
  const cause = Object.assign(new Error('duplicate key value violates unique constraint "agent_sessions_organization_user_source_external_unique"'), {
    name: "PostgresError",
    code: "23505",
    constraint_name: "agent_sessions_organization_user_source_external_unique",
    table_name: "agent_sessions",
    detail: `Key (cwd)=(${WORKING_DIRECTORY}) already exists.`,
  });
  return new DrizzleQueryError(FAILED_QUERY, [WORKING_DIRECTORY, COMMIT_SUBJECT], cause);
}

async function requestFailingOn(error: Error): Promise<{ response: Response; logged: string }> {
  const now = new Date("2026-08-06T14:00:00.000Z");
  const auth = await createTestAuth(config, now);
  const accounts: AccountStore = {
    resolve: async () => {
      throw error;
    },
    findOrganization: async () => null,
    joinOrganization: async () => {
      throw error;
    },
  };
  const app = createApp({ config, keys: auth.keys, accounts, clock: () => now });
  const logError = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const response = await app.request("http://api.test/me", { headers: { authorization: await auth.bearer(USER_ID) } });

  return { response, logged: logError.mock.calls.map((call) => format(...call)).join("\n") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the unexpected-error log", () => {
  it("keeps a failed query's values out of the log", async () => {
    const { response, logged } = await requestFailingOn(failedInsert());

    expect(response.status).toBe(500);
    expect(logged).not.toContain(WORKING_DIRECTORY);
    expect(logged).not.toContain(COMMIT_SUBJECT);
  });

  it("still names the failed statement, the database's error code and where it was raised", async () => {
    const { logged } = await requestFailingOn(failedInsert());

    expect(logged).toContain(FAILED_QUERY);
    expect(logged).toContain("23505");
    expect(logged).toContain("agent_sessions_organization_user_source_external_unique");
    expect(logged).toContain("errors.test.ts");
  });

  it("keeps a value that spans lines out of the call frames", () => {
    const spanning = `first line\n    at ${WORKING_DIRECTORY}`;

    const logged = format(loggableError(new DrizzleQueryError(FAILED_QUERY, [spanning, COMMIT_SUBJECT], new Error("failed"))));

    expect(logged).toContain(FAILED_QUERY);
    expect(logged).not.toContain(WORKING_DIRECTORY);
    expect(logged).not.toContain(COMMIT_SUBJECT);
  });

  it("logs any other failure whole, so it stays diagnosable", async () => {
    const { response, logged } = await requestFailingOn(new Error("the report fold lost its anchor"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: { code: "internal_error", message: "An unexpected error occurred." } });
    expect(logged).toContain("the report fold lost its anchor");
  });
});
