import { Link } from "react-router";
import "./filter-tabs.css";

export interface FilterTab {
  to: string;
  name: string;
  current: boolean;
}

export function FilterTabs({ label, tabs }: { label: string; tabs: readonly FilterTab[] }) {
  return (
    <nav aria-label={label} className="filter-tabs">
      {tabs.map((tab) => (
        <Link key={tab.name} to={tab.to} aria-current={tab.current ? "page" : undefined}>
          {tab.name}
        </Link>
      ))}
    </nav>
  );
}
