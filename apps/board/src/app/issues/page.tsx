"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { REPO, REPO_URL } from "../repo";
import WaveBudget from "./wave-budget";

type Issue = {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  updated_at: string;
  assignees: Array<{ login: string }>;
  labels: Array<{ name: string; description?: string }>;
};

type Filter = "open" | "needs" | "outside" | "assigned" | "people" | "closed" | "all";

const FALLBACK: Issue[] = [];

type BoardData = { issues: Issue[]; closedTotal: number | null; fetchedAt: string; error?: string };

function isWave(issue: Issue) {
  return issue.labels.some(
    (label) =>
      label.name.toLowerCase() === "stellar wave" ||
      /approved issue for .+ wave program/i.test(label.description ?? ""),
  );
}

function labelNames(issue: Issue) {
  return issue.labels.map((label) => label.name.toLowerCase());
}

function complexity(issue: Issue) {
  const label = labelNames(issue).find((name) => name.startsWith("complexity:"));
  return label ? label.replace("complexity:", "").trim() : "Unclassified";
}

function priority(issue: Issue) {
  const labels = labelNames(issue);
  if (labels.some((label) => label.includes("critical"))) return "Critical";
  if (labels.some((label) => label.includes("high"))) return "High";
  return "Standard";
}

function isStale(issue: Issue) {
  return (
    issue.state === "open" && Date.now() - Date.parse(issue.updated_at) > 14 * 24 * 60 * 60 * 1000
  );
}

function age(updated: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(updated)) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days < 30
    ? `${days}d ago`
    : new Date(updated).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function Stat({ label, value, tone = "" }: { label: string; value: number; tone?: string }) {
  return (
    <div className="issue-stat">
      <div className={`issue-stat-number ${tone}`}>{value}</div>
      <div className="issue-stat-label">{label}</div>
    </div>
  );
}

function IssueCard({ issue }: { issue: Issue }) {
  const assigned = issue.assignees.map((assignee) => assignee.login);
  return (
    <article className="issue-card">
      <div className="issue-card-top">
        <a href={issue.html_url} target="_blank" rel="noreferrer" className="issue-number">
          #{issue.number}
        </a>
        <span className="issue-pill">{issue.state === "open" ? "Open" : "Closed"}</span>
        <span className={`issue-pill ${isWave(issue) ? "wave" : "muted"}`}>
          {isWave(issue) ? "Stellar Wave" : "No Wave label"}
        </span>
        {priority(issue) !== "Standard" && (
          <span className="issue-pill priority">{priority(issue)}</span>
        )}
        {isStale(issue) && <span className="issue-pill stale">Stale</span>}
      </div>
      <a href={issue.html_url} target="_blank" rel="noreferrer" className="issue-title">
        {issue.title}
      </a>
      <div className="issue-card-foot">
        <span className={assigned.length ? "" : "unassigned"}>
          ◉ {assigned.length ? assigned.join(", ") : "Unassigned"}
        </span>
        <span>
          {complexity(issue)} · {age(issue.updated_at)}
        </span>
      </div>
    </article>
  );
}

export default function IssuesPage() {
  const [issues, setIssues] = useState<Issue[]>(FALLBACK);
  const [filter, setFilter] = useState<Filter>("open");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("Loading GitHub…");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [closedTotal, setClosedTotal] = useState<number | null>(null);

  // A ref, not state, guards against overlapping requests: depending on
  // `loading` would give `refresh` a new identity after every request and
  // re-run the effect below in an endless fetch loop.
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/issues", { cache: "no-store" });
      const data = (await response.json()) as BoardData;
      if (!response.ok || data.error)
        throw new Error(data.error ?? `Server returned ${response.status}`);
      setIssues(data.issues);
      setClosedTotal(data.closedTotal);
      setStatus(
        `Updated ${new Date(data.fetchedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
      );
    } catch (cause) {
      setError(
        `Could not refresh GitHub issues. ${cause instanceof Error ? cause.message : "Showing the last available list."}`,
      );
      setStatus("Showing saved data");
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  // The initial fetch synchronizes this client page with GitHub after hydration.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const counts = useMemo(() => {
    const open = issues.filter((issue) => issue.state === "open");
    const wave = open.filter(isWave);
    return {
      open: open.length,
      wave: wave.length,
      assigned: wave.filter((issue) => issue.assignees.length > 0).length,
      unassigned: wave.filter((issue) => issue.assignees.length === 0).length,
      outside: open.filter((issue) => !isWave(issue)).length,
      closed: closedTotal ?? issues.filter((issue) => issue.state === "closed").length,
      contributors: new Set(open.flatMap((issue) => issue.assignees.map((a) => a.login))).size,
      stale: open.filter(isStale).length,
      attention: open.filter(
        (issue) => (isWave(issue) && issue.assignees.length === 0) || isStale(issue),
      ).length,
    };
  }, [issues, closedTotal]);

  const loadedClosed = issues.length - counts.open;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return issues
      .filter((issue) => {
        const searchable =
          `${issue.number} ${issue.title} ${issue.assignees.map((a) => a.login).join(" ")}`.toLowerCase();
        if (needle && !searchable.includes(needle)) return false;
        if (filter === "needs")
          return issue.state === "open" && isWave(issue) && issue.assignees.length === 0;
        if (filter === "outside") return issue.state === "open" && !isWave(issue);
        if (filter === "assigned")
          return issue.state === "open" && isWave(issue) && issue.assignees.length > 0;
        if (filter === "closed") return issue.state === "closed";
        if (filter === "all" || filter === "people") return true;
        return issue.state === "open";
      })
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  }, [filter, issues, query]);

  const lanes = useMemo(() => {
    if (filter === "people") {
      const people = new Map<string, Issue[]>();
      for (const issue of filtered) {
        if (issue.state !== "open") continue;
        for (const { login } of issue.assignees) {
          people.set(login, [...(people.get(login) ?? []), issue]);
        }
      }
      return [...people.entries()].map(([name, items]) => ({
        name,
        subtitle: `${items.length} assigned issue${items.length === 1 ? "" : "s"}`,
        items,
      }));
    }
    if (filter === "closed")
      return [
        {
          name: "Closed issues",
          subtitle: `${loadedClosed} most recently updated of ${counts.closed}`,
          items: filtered,
        },
      ];
    const open = filtered.filter((issue) => issue.state === "open");
    return [
      {
        name: "Open · no Wave label",
        subtitle: "Not currently labeled for Stellar Wave",
        items: open.filter((issue) => !isWave(issue)),
      },
      {
        name: "Wave-labeled · unassigned",
        subtitle: "Waiting for an assignee",
        items: open.filter((issue) => isWave(issue) && issue.assignees.length === 0),
      },
      {
        name: "Wave-labeled · assigned",
        subtitle: "Assigned on GitHub",
        items: open.filter((issue) => isWave(issue) && issue.assignees.length > 0),
      },
      ...(filter === "all"
        ? [
            {
              name: "Closed",
              subtitle: `${loadedClosed} most recently updated of ${counts.closed}`,
              items: filtered.filter((issue) => issue.state === "closed"),
            },
          ]
        : []),
    ];
  }, [filter, filtered, loadedClosed, counts.closed]);

  const tabs: Array<[Filter, string, number]> = [
    ["open", "Open", counts.open],
    ["needs", "Wave unassigned", counts.unassigned],
    ["outside", "No Wave label", counts.outside],
    ["assigned", "Wave assigned", counts.assigned],
    ["people", "By assignee", counts.contributors],
    ["closed", "Closed", counts.closed],
    ["all", "All issues", counts.open + counts.closed],
  ];

  return (
    <main className="issue-shell">
      <header className="issue-topbar">
        <div className="issue-brand">
          <div className="issue-mark">AF</div>
          <div>
            <h1>Issue board</h1>
          </div>
        </div>
        <div className="issue-actions">
          <span className="issue-sync">
            <span className="issue-dot" />
            {status}
          </span>
          <button
            type="button"
            className="issue-button"
            onClick={() => void refresh()}
            disabled={loading}
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>
      <div className="issue-intro">
        <span>Open issues, Wave labels and assignments, read from GitHub.</span>
        <code>{REPO.replace("/", " / ")}</code>
      </div>
      <section className="issue-stats">
        <Stat label="Open issues" value={counts.open} tone="blue" />
        <Stat label="Stellar Wave label" value={counts.wave} tone="green" />
        <Stat label="Wave assigned" value={counts.assigned} tone="blue" />
        <Stat label="Wave unassigned" value={counts.unassigned} tone="amber" />
        <Stat label="No Wave label" value={counts.outside} tone="amber" />
        <Stat label="Closed" value={counts.closed} />
      </section>
      <section className="issue-pulse">
        <div className="issue-pulse-copy">
          <div className="issue-eyebrow">Repository operating pulse</div>
          {counts.open === 0 && issues.length > 0 ? (
            <>
              <h2>The queue is clear.</h2>
              <p>
                There are no open issues right now. {counts.closed} issues have been closed so far.
              </p>
            </>
          ) : (
            <>
              <h2>Open queue</h2>
              <p>
                Unassigned Wave issues are ready for contributors; issues untouched for 14 days may
                need a nudge.
              </p>
              <div className="issue-progress">
                <span>
                  <b>{counts.open ? Math.round((counts.assigned / counts.open) * 100) : 0}%</b>{" "}
                  ownership coverage
                </span>
                <div>
                  <i
                    style={{
                      width: `${counts.open ? Math.round((counts.assigned / counts.open) * 100) : 0}%`,
                    }}
                  />
                </div>
              </div>
            </>
          )}
        </div>
        <div className="issue-pulse-metrics">
          <div>
            <strong>{counts.attention}</strong>
            <span>needs attention</span>
          </div>
          <div>
            <strong>{counts.stale}</strong>
            <span>stale &gt; 14 days</span>
          </div>
          <div>
            <strong>{counts.contributors}</strong>
            <span>assigned on open issues</span>
          </div>
        </div>
      </section>
      {counts.open > 0 && (
        <section className="issue-next">
          <div className="issue-section-heading">
            <div>
              <h2>Unassigned Wave issues</h2>
            </div>
            <button type="button" className="issue-link-button" onClick={() => setFilter("needs")}>
              See all unassigned
            </button>
          </div>
          <div className="issue-next-grid">
            {issues
              .filter(
                (issue) => issue.state === "open" && isWave(issue) && issue.assignees.length === 0,
              )
              .slice(0, 3)
              .map((issue) => (
                <a
                  className="issue-next-card"
                  href={issue.html_url}
                  target="_blank"
                  rel="noreferrer"
                  key={issue.number}
                >
                  <span>
                    #{issue.number} · {complexity(issue)}
                  </span>
                  <strong>{issue.title}</strong>
                  <small>{priority(issue)} priority</small>
                </a>
              ))}
            {issues.filter(
              (issue) => issue.state === "open" && isWave(issue) && issue.assignees.length === 0,
            ).length === 0 && (
              <div className="issue-next-empty">
                All Wave-labeled issues are currently assigned. Explore the full queue for the next
                opportunity.
              </div>
            )}
          </div>
        </section>
      )}
      <WaveBudget />
      {error && <div className="issue-error">{error}</div>}
      <div className="issue-controls">
        <div className="issue-tabs">
          {tabs.map(([id, label, count]) => (
            <button
              type="button"
              key={id}
              className={`issue-tab ${filter === id ? "selected" : ""}`}
              onClick={() => setFilter(id)}
            >
              {label} <span>{count}</span>
            </button>
          ))}
        </div>
        <input
          className="issue-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search title, issue number, contributor"
        />
      </div>
      <section
        className={`issue-board ${filter === "people" ? "people" : filter === "closed" ? "single" : filter === "all" ? "four" : ""}`}
      >
        {issues.length === 0 ? (
          <div className="issue-loading">Loading issues from GitHub…</div>
        ) : (
          lanes.map((lane) => (
            <section className="issue-lane" key={lane.name}>
              <div className="issue-lane-head">
                <div>
                  <strong>{lane.name}</strong>
                  <small>{lane.subtitle}</small>
                </div>
                <b>{lane.items.length}</b>
              </div>
              <div className="issue-cards">
                {lane.items.length ? (
                  lane.items.map((issue) => <IssueCard key={issue.number} issue={issue} />)
                ) : (
                  <div className="issue-empty">No issues in this view</div>
                )}
              </div>
            </section>
          ))
        )}
      </section>
      <p className="issue-footnote">
        This board reads public GitHub issues, assignees, and labels. The Stellar Wave label does
        not confirm Drips approval or issue availability. Data is cached, so a change on GitHub can
        take up to half an hour to show here.{" "}
        <a href={`${REPO_URL}/issues`} target="_blank" rel="noreferrer">
          Open all issues on GitHub
        </a>
      </p>
    </main>
  );
}
