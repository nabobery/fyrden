import { HOOK_EVENTS, type HookEvent } from "../lib/hooks.js";
import { Message } from "./message.js";
import { SecretValue } from "./secret-value.js";

/** A signing secret the API answered with: shown this once, never kept by the page. */
export function NewSigningSecret({ title, secret }: { title: string; secret: string }) {
  return (
    <Message tone="success">
      <h2>{title}</h2>
      <p>
        <strong>Copy it now: it is not shown again.</strong> Verify each delivery's{" "}
        <code>webhook-signature</code> header with it.
      </p>
      <SecretValue kind="token" value={secret} />
    </Message>
  );
}

/** A webhook's URL, events and state, as the create and edit forms both ask for them. */
export function HookFields({
  url,
  events,
  active,
  error,
}: {
  url: string;
  events: readonly string[];
  active: boolean;
  error?: string | undefined;
}) {
  const every = events.includes("*");
  return (
    <>
      <label htmlFor="hook-url">Payload URL</label>
      <input
        id="hook-url"
        name="url"
        type="url"
        inputMode="url"
        required
        maxLength={2048}
        spellCheck={false}
        autoComplete="off"
        placeholder="https://example.com/webhooks"
        defaultValue={url}
        aria-describedby={error ? "hook-url-hint hook-error" : "hook-url-hint"}
        aria-invalid={error ? true : undefined}
      />
      <p id="hook-url-hint" className="muted">
        Fyrden posts JSON here, signed with Standard Webhooks headers. https only (http for a public
        repository); private and loopback addresses are refused.
      </p>
      {error && (
        <p id="hook-error" className="error">
          {error}
        </p>
      )}
      <fieldset className="choice-list hook-events">
        <legend>Events</legend>
        {HOOK_EVENTS.map((e: HookEvent) => (
          <div key={e}>
            <input
              id={`event-${e === "*" ? "all" : e}`}
              type="checkbox"
              name="events"
              value={e}
              defaultChecked={e === "*" ? every : !every && events.includes(e)}
            />
            <label htmlFor={`event-${e === "*" ? "all" : e}`}>
              {e === "*" ? "Every event, including ones added later" : <code>{e}</code>}
            </label>
          </div>
        ))}
      </fieldset>
      <div className="choice-list">
        <div>
          <input id="hook-active" type="checkbox" name="active" defaultChecked={active} />
          <label htmlFor="hook-active">Active</label>
          <p className="muted">Deliver events as they happen; off, nothing is sent.</p>
        </div>
      </div>
    </>
  );
}
