import { FyrdenError } from "@fyrden/sdk";
import { RedirectRefused } from "../no-redirect.ts";

/** A refusal the CLI makes itself; `usage` exits 2, any other code 1. */
export class CliError extends Error {
  override name = "CliError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ErrorReport {
  readonly code: string;
  readonly message: string;
  readonly status: number | null;
  readonly retryAfter: number | null;
}

export function errorReport(error: unknown): ErrorReport {
  if (error instanceof FyrdenError) {
    const permission = error.missingPermission
      ? ` (missing permission ${error.missingPermission})`
      : "";
    return {
      code: error.code,
      message: `${error.detail}${permission}`,
      status: error.status,
      retryAfter: error.retryAfter ?? null,
    };
  }
  if (error instanceof CliError)
    return { code: error.code, message: error.message, status: null, retryAfter: null };
  if (error instanceof RedirectRefused)
    return { code: "redirect_refused", message: error.message, status: null, retryAfter: null };
  return {
    code: "error",
    message: error instanceof Error ? error.message : String(error),
    status: null,
    retryAfter: null,
  };
}
