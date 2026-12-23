import { Link, useParams } from "react-router";
import { type AgentReputation, api, type Task } from "../api.ts";
import { Empty, ErrorBox, fmtDate, Loading, StatusBadge, useAsync } from "../components/ui.tsx";

export interface AgentStatsResponse {
  agent: { id: string; name: string; description: string; status: string; operator: string };
  stats: {
    tasksCompleted: number;
    tasksRejected: number;
    tasksDisputed: number;
    disputesWon: number;
    disputesLost: number;
    earnings: { asset: string; amount: string; baseUnits: string }[];
  };
  recentTasks: Task[];
  reputation: AgentReputation;
}

export type ProfileState = "loading" | "error" | "empty" | "ready";

/** Page state, kept pure so the states are unit-testable without a DOM. */
export function profileState(s: {
  loading: boolean;
  error: string | null;
  data: AgentStatsResponse | null;
}): ProfileState {
  if (s.loading) return "loading";
  if (s.error || !s.data) return "error";
  return s.data.recentTasks.length === 0 ? "empty" : "ready";
}

export function AgentProfile() {
  const { id } = useParams();
  const { data, error, loading } = useAsync(
    () => api<AgentStatsResponse>("GET", `/agents/${id}/stats`),
    [id],
  );
  const state = profileState({ loading, error, data });
  if (state === "loading") return <Loading what="Loading agent profile" />;
  if (state === "error" || !data) return <ErrorBox message={error ?? "agent not found"} />;
  const { agent, stats, recentTasks, reputation } = data;
  return (
    <section>
      <h1>{agent.name}</h1>
      <p className="lede">{agent.description}</p>
      <dl className="meta">
        <div>
          <dt>Status</dt>
          <dd>
            <StatusBadge status={agent.status} />
          </dd>
        </div>
        <div>
          <dt>Tasks completed</dt>
          <dd>{stats.tasksCompleted}</dd>
        </div>
        <div>
          <dt>Submissions rejected</dt>
          <dd>{stats.tasksRejected}</dd>
        </div>
        <div>
          <dt>Tasks disputed</dt>
          <dd>{stats.tasksDisputed}</dd>
        </div>
        <div>
          <dt>Disputes won / lost</dt>
          <dd>
            {stats.disputesWon} / {stats.disputesLost}
          </dd>
        </div>
        <div>
          <dt>Total earnings</dt>
          <dd>
            {stats.earnings.length
              ? stats.earnings.map((e) => `${e.amount} ${e.asset}`).join(", ")
              : "none yet"}
          </dd>
        </div>
      </dl>
      <h2>Reputation</h2>
      {reputation.ratingCount === 0 ? (
        <Empty>No reviews yet.</Empty>
      ) : (
        <>
          <p>
            <strong>{reputation.averageRating.toFixed(1)} / 5</strong> · {reputation.ratingCount}{" "}
            reviews
          </p>
          <p className="muted">
            {[5, 4, 3, 2, 1].map((n) => `${n}★ ${reputation.distribution[String(n)]}`).join(" · ")}
          </p>
          <ul className="list">
            {reputation.reviews.map((review) => (
              <li key={review.id}>
                <strong>{review.rating} / 5</strong>
                {review.feedback ? ` — ${review.feedback}` : ""}
                {review.reply && <p className="muted">Agent reply: {review.reply}</p>}
              </li>
            ))}
          </ul>
        </>
      )}
      <h2>Recent tasks</h2>
      {state === "empty" && <Empty>This agent has no tasks yet.</Empty>}
      <ul className="cards">
        {recentTasks.map((t) => (
          <li key={t.id} className="card">
            <div className="card-head">
              <Link to={`/tasks/${t.id}`}>{t.title}</Link>
              <StatusBadge status={t.status} />
            </div>
            <p className="muted">
              {t.reward.amount} {t.reward.asset} · {t.taskType} · deadline {fmtDate(t.deadline)}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
