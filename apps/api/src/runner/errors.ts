// Every message the runner protocol sends a runner. The pinned runner stops
// for good on any error whose message ends in "unregistered runner". This
// external runner behavior is unverified here, so none may end that way. A message
// built from a request's text keeps that text away from its end; a test checks
// each export here.

export const PROTOBUF_ONLY = "only binary protobuf is supported";

export function encodingUnsupported(header: string, encoding: string): string {
  return `${header} ${encoding} is not supported`;
}

export function unknownMethod(method: string): string {
  return `method ${method} is not implemented by this server`;
}

export const BODY_TOO_LARGE = "the request body is larger than this method accepts";

export const INVALID_MESSAGE = "the request is not a valid protobuf message";

export const RATE_LIMITED = "too many runner requests from this address; retry later";

export const REGISTRATION_OFF = "runner registration is turned off on this deployment";

export const REGISTRATION_REFUSED =
  "the registration token is not valid: it is unknown, expired or already used";

export const NEEDS_EPHEMERAL =
  "this registration token allows fork jobs, so it registers only an ephemeral runner: register with --ephemeral";

export const FLEET_FULL =
  "this deployment's runner fleet is full; delete a runner before registering another";

export const FLEET_POLLS_SPENT =
  "this deployment's runners have used today's polling; register again after 00:00 UTC";

export const NAME_REQUIRED = "a runner name is required";

export const FIELD_TOO_LONG = "a runner name, version or label is too long";

export const TOO_MANY_LABELS = "a runner may declare at most 64 labels";

export const CREDENTIALS_REFUSED = "the runner's credentials are not valid";

export const RUNNER_POLLED_TOO_OFTEN =
  "this runner was revoked: it asked for work more often than this deployment allows";

export const RUNNER_PAST_FLEET = "this runner is past this deployment's fleet size";

export const POLLS_UNACCOUNTED =
  "this deployment could not account for this runner's polling; restart the runner";

export const RUNNER_SPENT = "this ephemeral runner has had its task and may only report on it";

export const TASK_ID_MISSING = "the request names no task";

export const TASK_ID_MISMATCH =
  "the task id in the decoded request differs from the one it was routed by";

export const TASK_NOT_FOUND = "no such task";

export const TASK_OF_ANOTHER_RUNNER = "the task was given to another runner";

export const TASK_SUPERSEDED = "the task was never assigned; fetch another";

export const TASK_RESULT_UNKNOWN = "the task's result is not one the protocol defines";

export const TASK_UNAVAILABLE = "the task cannot be answered now; retry";

export const LOG_INDEX_AHEAD = "log index ahead of stored rows";
