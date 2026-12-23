import {
  type ChangeEvent,
  type KeyboardEvent,
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { Markdown } from "./markdown.js";
import "./markdown-editor.css";

type Tab = "write" | "preview";

/**
 * A Markdown field: a plain `<textarea>` as the server draws it (and
 * without a script), with `Write` and `Preview` tabs once hydrated. The
 * preview is `<Markdown>`'s safe rendering (raw HTML escaped, safe link
 * protocols only). The textarea stays in the form while previewing, so
 * its value is sent and `form.reset()` clears it. Cmd+Enter (Ctrl+Enter
 * elsewhere) submits its form with the button marked
 * `data-shortcut-submit`, or the form's default button. Its form's reset
 * returns it to `Write`; a submit its field refuses shows and focuses it.
 */
export function MarkdownEditor({
  id,
  name,
  label,
  defaultValue,
  value,
  onChange,
  required,
  textareaRef,
  describedBy,
}: {
  id?: string;
  name: string;
  label: string;
  defaultValue?: string | undefined;
  /** Controlled text; with it, `onChange` keeps it. */
  value?: string;
  onChange?: (value: string) => void;
  required?: boolean;
  textareaRef?: Ref<HTMLTextAreaElement | null>;
  describedBy?: string;
}) {
  const own = useId();
  const fieldId = id ?? `${own}-field`;
  const field = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(textareaRef, () => field.current as HTMLTextAreaElement);
  const [hydrated, setHydrated] = useState(false);
  const [tab, setTab] = useState<Tab>("write");
  const [shown, setShown] = useState("");
  const refocus = useRef(false);
  useEffect(() => setHydrated(true), []);
  useEffect(() => {
    const form = field.current?.form;
    if (!form) return;
    const onReset = () => {
      setTab("write");
      setShown("");
    };
    form.addEventListener("reset", onReset);
    return () => form.removeEventListener("reset", onReset);
  }, []);
  useEffect(() => {
    if (tab === "write" && refocus.current) {
      refocus.current = false;
      field.current?.focus();
    }
  }, [tab]);
  const choose = (next: Tab) => {
    if (next === "preview") setShown(field.current?.value ?? "");
    setTab(next);
  };
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next: Tab = tab === "write" ? "preview" : "write";
    choose(next);
    document.getElementById(`${own}-${next}-tab`)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing)
      return;
    const form = event.currentTarget.form;
    if (!form) return;
    event.preventDefault();
    const submitter = form.querySelector<HTMLButtonElement>("button[data-shortcut-submit]");
    if (submitter?.disabled) return;
    form.requestSubmit(submitter ?? undefined);
  };
  const controlled =
    value !== undefined
      ? {
          value,
          onChange: (e: ChangeEvent<HTMLTextAreaElement>) => onChange?.(e.currentTarget.value),
        }
      : {
          defaultValue,
          onChange:
            onChange && ((e: ChangeEvent<HTMLTextAreaElement>) => onChange(e.currentTarget.value)),
        };
  const tabProps = (which: Tab) => ({
    id: `${own}-${which}-tab`,
    type: "button" as const,
    role: "tab",
    "aria-selected": tab === which,
    "aria-controls": `${own}-${which}`,
    tabIndex: tab === which ? 0 : -1,
    onClick: () => choose(which),
    onKeyDown: onTabKey,
  });
  return (
    <div className="markdown-editor">
      <div className="markdown-editor-head">
        <label htmlFor={fieldId}>{label}</label>
        {hydrated && (
          <div role="tablist" aria-label="Write or preview" className="markdown-editor-tabs">
            <button {...tabProps("write")}>Write</button>
            <button {...tabProps("preview")}>Preview</button>
          </div>
        )}
      </div>
      <div
        id={`${own}-write`}
        {...(hydrated && { role: "tabpanel", "aria-labelledby": `${own}-write-tab` })}
        hidden={tab !== "write"}
      >
        <textarea
          id={fieldId}
          name={name}
          className="short"
          required={required}
          ref={field}
          aria-describedby={describedBy}
          onKeyDown={onKeyDown}
          onInvalid={() => {
            if (tab === "write") return;
            refocus.current = true;
            setTab("write");
          }}
          {...controlled}
        />
      </div>
      {hydrated && (
        <div
          id={`${own}-preview`}
          role="tabpanel"
          aria-labelledby={`${own}-preview-tab`}
          className="markdown-editor-preview"
          hidden={tab !== "preview"}
        >
          {tab === "preview" &&
            (shown.trim() ? (
              <Markdown source={shown} />
            ) : (
              <p className="muted">Nothing to preview.</p>
            ))}
        </div>
      )}
    </div>
  );
}
