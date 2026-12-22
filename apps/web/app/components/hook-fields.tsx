import { HOOK_EVENTS, type HookEvent, type HookFormError } from "../lib/hooks.js";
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

export function HookFields({
  url,
  events,
  active,
  error,
  shown,
}: {
  url: string;
  events: readonly string[];
  active: boolean;
  error?: HookFormError | undefined;
  shown?: { url: string; events: readonly string[]; active: boolean };
}) {
  const every = events.includes("*");
  const urlError = error?.field === "url" ? error.message : undefined;
  const eventsError = error?.field === "events" ? error.message : undefined;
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
        aria-describedby={urlError ? "hook-url-hint hook-url-error" : "hook-url-hint"}
        aria-invalid={urlError ? true : undefined}
      />
      <p id="hook-url-hint" className="muted">
        Fyrden posts JSON here, signed with Standard Webhooks headers. https only (http for a public
        repository); private and loopback addresses are refused.
      </p>
      {urlError && (
        <p id="hook-url-error" className="error" role="alert">
          {urlError}
        </p>
      )}
      {error?.field === "form" && <Message tone="error">{error.message}</Message>}
      <fieldset
        className="choice-list hook-events"
        aria-describedby={eventsError ? "hook-events-error" : undefined}
      >
        <legend>Events</legend>
        {eventsError && (
          <p id="hook-events-error" className="error" role="alert">
            {eventsError}
          </p>
        )}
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
      {shown && (
        <>
          <input type="hidden" name="shown_url" value={shown.url} />
          {shown.events.map((e) => (
            <input key={e} type="hidden" name="shown_events" value={e} />
          ))}
          {shown.active && <input type="hidden" name="shown_active" value="on" />}
        </>
      )}
    </>
  );
}
