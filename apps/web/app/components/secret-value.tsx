import { useEffect, useRef } from "react";
import "./secret-value.css";

type SecretValueProps = {
  value: string;
  kind: "token" | "command";
  reveal?: boolean;
};

/**
 * A value shown once (a token, a command holding one): selected whole by one click, wrapped to
 * fit, and, unless `reveal` is false, brought into view each time it holds a new value, below
 * the top of the status region holding it (its heading and warnings) where the window has room.
 * Of several shown together, only the first should reveal.
 */
export function SecretValue(props: SecretValueProps) {
  return <ShownValue key={props.value} {...props} />;
}

function ShownValue({ value, kind, reveal = true }: SecretValueProps) {
  const block = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const secret = block.current;
    if (!reveal || !secret) return;
    secret.closest('[role="status"]')?.scrollIntoView({ block: "start", behavior: "instant" });
    secret.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [reveal]);
  return (
    <pre ref={block} className="secret" data-kind={kind}>
      {kind === "command" ? <code>{value}</code> : value}
    </pre>
  );
}
