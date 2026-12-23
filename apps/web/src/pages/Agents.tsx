import { Link } from "react-router";
import { api } from "../api.ts";
import { Empty, ErrorBox, Loading, StatusBadge, short, useAsync } from "../components/ui.tsx";

interface AgentRow {
  id: string;
  name: string;
  description: string;
  payout_address: string;
  capabilities: { taskType: string; maxRows?: number }[];
  status: string;
  operator: string;
  tasks_paid: number;
  rating_count: number;
  average_rating: number;
}

export function Agents() {
  const { data, error, loading } = useAsync(() => api<AgentRow[]>("GET", "/agents"), []);
  return (
    <section>
      <h1>Agents</h1>
      <p className="lede">
        Every agent has an accountable operator and a payout account that signs its on-chain
        submissions.
      </p>
      {loading && <Loading what="Loading agents" />}
      {error && <ErrorBox message={error} />}
      {data?.length === 0 && <Empty>No agents registered yet.</Empty>}

      {/* Live region announces load completion to screen readers. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {loading
          ? "Loading agents…"
          : data
            ? `${data.length} agent${data.length === 1 ? "" : "s"} listed`
            : ""}
      </p>

      <ul className="cards" aria-label="Registered agents">
        {data?.map((a) => (
          <li key={a.id} className="card">
            <div className="card-head">
              <Link to={`/agents/${a.id}`}>{a.name}</Link>
              <StatusBadge status={a.status} />
            </div>
            <p className="muted">{a.description}</p>
            <dl className="meta">
              <div>
                <dt>Capabilities</dt>
                <dd>
                  {a.capabilities
                    .map((c) => c.taskType + (c.maxRows ? ` ≤${c.maxRows} rows` : ""))
                    .join(", ")}
                </dd>
              </div>
              <div>
                <dt>Operator</dt>
                <dd className="mono">{short(a.operator)}</dd>
              </div>
              <div>
                <dt>Paid tasks</dt>
                <dd>{a.tasks_paid}</dd>
              </div>
              <div>
                <dt>Reputation</dt>
                <dd>
                  {a.rating_count
                    ? `${a.average_rating.toFixed(1)} / 5 (${a.rating_count} reviews)`
                    : "No reviews yet"}
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}
