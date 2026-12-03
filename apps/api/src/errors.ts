import { apiErrorSchema, type ApiError, type ApiErrorCode } from "@siqshift/shared";
import { DrizzleQueryError } from "drizzle-orm";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

const statusByCode: Record<ApiErrorCode, ContentfulStatusCode> = {
  validation_error: 400,
  invalid_credentials: 401,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  session_already_running: 409,
  project_archived: 409,
  invalid_session_stop: 400,
  rate_limited: 429,
  internal_error: 500,
};

export class AppError extends Error {
  public readonly code: ApiErrorCode;
  public readonly status: ContentfulStatusCode;
  public readonly details: Record<string, unknown> | undefined;

  public constructor(code: ApiErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = statusByCode[code];
    this.details = details;
  }
}

export function errorBody(error: AppError): ApiError {
  const candidate = error.details === undefined
    ? { error: { code: error.code, message: error.message } }
    : { error: { code: error.code, message: error.message, details: error.details } };
  return apiErrorSchema.parse(candidate);
}

export function jsonError(context: Context, error: AppError, status: ContentfulStatusCode = error.status): Response {
  return context.json(errorBody(error), status);
}

/**
 * What a log line may keep of an error. Drizzle writes every value a failed
 * query was sent - a working directory, a commit subject, an email - into its
 * message, its stack and its `params`, and the driver's `detail` repeats key
 * values, so a failed query is logged by its statement, the database's error
 * code, the names it reports and its call frames. Any other error is logged whole.
 */
export function loggableError(error: unknown): unknown {
  if (!(error instanceof DrizzleQueryError)) return error;
  // The driver's fields (postgres-js's PostgresError) are its own enumerable properties.
  const cause: Record<string, unknown> = Object.fromEntries(Object.entries(error.cause ?? {}));
  // The stack opens with the message, one line for each of its lines, values and all.
  const messageLineCount = error.message.split("\n").length;
  return {
    query: error.query,
    code: cause.code,
    constraint: cause.constraint_name,
    table: cause.table_name,
    column: cause.column_name,
    frames: error.stack?.split("\n").slice(messageLineCount).join("\n"),
  };
}

/** The one line a log may carry for an error: a failed query by its statement and code, never its values. */
export function loggableMessage(error: unknown): string {
  if (!(error instanceof DrizzleQueryError)) return error instanceof Error ? error.message : String(error);
  const { code } = Object.fromEntries(Object.entries(error.cause ?? {}));
  return `Failed query${code === undefined ? "" : ` (${String(code)})`}: ${error.query}`;
}

export function handleAppError(error: Error, context: Context): Response {
  if (error instanceof AppError) {
    return jsonError(context, error);
  }
  // The response stays generic; the log keeps the real failure diagnosable.
  console.error("siqshift-api: unexpected error", loggableError(error));
  return jsonError(context, new AppError("internal_error", "An unexpected error occurred."));
}
