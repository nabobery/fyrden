import {
  ACCESSES,
  FORKS_WARNING,
  PUBLIC_WARNING,
  type Runner,
  type RunnerAccess,
  type RunnerErrors,
  type RunnerTone,
  runnerStatus,
} from "../lib/runners.js";
import { describedBy, FieldError } from "./ci-settings-ui.js";
import { StatusBadge, type StatusTone } from "./status-badge.js";

const TONE_OF_RUNNER = {
  serving: "active",
  unstarted: "inactive",
  busy: "running",
  spent: "done",
  ended: "cancelled",
  refused: "failed",
} as const satisfies Record<RunnerTone, StatusTone>;

export function RunnerState({ runner }: { runner: Runner }) {
  const status = runnerStatus(runner);
  return (
    <>
      <StatusBadge tone={TONE_OF_RUNNER[status.tone]}>{status.words}</StatusBadge>
      {status.reason && <span>{status.reason}</span>}
    </>
  );
}

export function AtMs({ ms }: { ms: number }) {
  const iso = new Date(ms).toISOString();
  return <time dateTime={iso}>{iso.slice(0, 10)}</time>;
}

function Check({
  name,
  label,
  warning,
  checked,
  error,
}: {
  name: string;
  label: string;
  warning: string;
  checked: boolean;
  error: string | undefined;
}) {
  return (
    <>
      <p>
        <input
          type="checkbox"
          id={name}
          name={name}
          defaultChecked={checked}
          {...describedBy(name, error)}
        />{" "}
        <label htmlFor={name} style={{ display: "inline" }}>
          {label}
        </label>
        <br />
        <span id={`${name}-hint`} className="muted">
          {warning}
        </span>
      </p>
      <FieldError id={`${name}-error`} message={error} />
    </>
  );
}

export function AccessFields({
  access,
  errors,
  forks,
}: {
  access: RunnerAccess;
  errors: RunnerErrors;
  /** Whether fork jobs may be chosen (an ephemeral runner, or a token's runner to come), else why not. */
  forks: true | string;
}) {
  return (
    <>
      <fieldset className="choice-list" {...describedBy("repository_access", errors.access, false)}>
        <legend>Repository access</legend>
        {ACCESSES.map((a) => (
          <p key={a.value}>
            <input
              type="radio"
              id={`access-${a.value}`}
              name="repository_access"
              value={a.value}
              required
              defaultChecked={a.value === access.repository_access}
              aria-describedby={`access-${a.value}-hint`}
            />{" "}
            <label htmlFor={`access-${a.value}`} style={{ display: "inline" }}>
              {a.label}
            </label>
            <br />
            <span id={`access-${a.value}-hint`} className="muted">
              {a.hint}
            </span>
          </p>
        ))}
        <FieldError id="repository_access-error" message={errors.access} />
      </fieldset>
      <fieldset className="choice-list">
        <legend>Less trusted jobs</legend>
        <Check
          name="allows_public"
          label="Allow public repositories"
          warning={PUBLIC_WARNING}
          checked={access.allows_public}
          error={errors.public}
        />
        {forks === true ? (
          <Check
            name="allows_forks"
            label="Allow pull requests from forks"
            warning={FORKS_WARNING}
            checked={access.allows_forks}
            error={errors.forks}
          />
        ) : (
          <p className="muted">{forks}</p>
        )}
      </fieldset>
    </>
  );
}
