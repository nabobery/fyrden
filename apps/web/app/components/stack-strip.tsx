import { Link } from "react-router";
import { pullPage } from "../lib/pulls.js";
import { LAYER_STATUS, landSummary, type PullStack } from "../lib/stacks.js";
import { BranchName } from "./pull-header.js";
import "./stack-strip.css";

export function StackStrip({
  owner,
  repo,
  number,
  stack,
}: {
  owner: string;
  repo: string;
  number: number;
  stack: PullStack;
}) {
  const land = landSummary(stack.land);
  return (
    <nav className="stack-strip" aria-label="Stack">
      <span className="stack-strip-trunk">
        Stack on <BranchName name={stack.trunk ?? ""} />
      </span>
      <ol className="stack-strip-layers">
        {stack.layers.map((layer) => (
          <li key={layer.number} data-status={layer.status}>
            <Link
              to={pullPage(owner, repo, layer.number)}
              title={layer.title}
              aria-current={layer.number === number ? "page" : undefined}
            >
              {`#${layer.number}`}
            </Link>{" "}
            <span className="stack-strip-status">{LAYER_STATUS[layer.status]}</span>
          </li>
        ))}
      </ol>
      {land && (
        <span className="stack-strip-land" role="status">
          {land}
        </span>
      )}
    </nav>
  );
}
