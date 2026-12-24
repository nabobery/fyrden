import { Link } from "react-router";
import { pullPage } from "../lib/pulls.js";
import {
  landSummary,
  layerStatus,
  STACK_READINESS,
  type StackReadiness,
  type StackSummary,
} from "../lib/stacks.js";
import { BranchName } from "./pull-header.js";
import "./stack-strip.css";

export function StackStrip({
  owner,
  repo,
  number,
  stack,
  readiness,
}: {
  owner: string;
  repo: string;
  number: number;
  stack: StackSummary;
  readiness: StackReadiness | null;
}) {
  const land = landSummary(stack.land);
  return (
    <nav className="stack-strip" aria-label="Stack">
      <span className="stack-strip-trunk">
        Stack on <BranchName name={stack.trunk ?? ""} />
      </span>
      <ol className="stack-strip-layers">
        {stack.layers.map((layer) => {
          const { status, label } = layerStatus(layer, readiness);
          return (
            <li key={layer.number} data-status={status}>
              <Link
                to={pullPage(owner, repo, layer.number)}
                title={layer.title}
                aria-current={layer.number === number ? "page" : undefined}
              >
                {`#${layer.number}`}
              </Link>{" "}
              <span className="stack-strip-status">{label}</span>
            </li>
          );
        })}
      </ol>
      {land && (
        <span className="stack-strip-land" role="status">
          {land}
        </span>
      )}
      {!readiness && (
        <Link
          className="stack-strip-readiness"
          to={`${pullPage(owner, repo, number)}?${STACK_READINESS}=readiness`}
        >
          Check readiness
        </Link>
      )}
    </nav>
  );
}
