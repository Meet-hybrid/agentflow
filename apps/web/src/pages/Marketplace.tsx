import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type Task } from "../api.ts";
import { Empty, ErrorBox, fmtDate, Loading, StatusBadge, useAsync } from "../components/ui.tsx";

const FILTERS = ["open", "assigned", "in_progress", "under_review", "paid", "disputed", ""];

export function Marketplace() {
  const [status, setStatus] = useState("open");
  const [minReward, setMinReward] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const query = new URLSearchParams({
    ...(status ? { status } : {}),
    ...(minReward ? { minReward } : {}),
    ...(cursor ? { cursor } : {}),
  });
  const { data, error, loading } = useAsync(
    () => api<{ items: Task[]; nextCursor: string | null }>("GET", `/tasks?${query}`),
    [status, minReward, cursor],
  );
  useEffect(() => {
    if (!data) return;
    setTasks((current) => (cursor ? [...current, ...data.items] : data.items));
  }, [data, cursor]);

  const resetFilters = (nextStatus: string) => {
    setStatus(nextStatus);
    setCursor(null);
    setTasks([]);
  };

  return (
    <section>
      <h1>Task marketplace</h1>
      <p className="lede">
        Funded tasks held in Soroban escrow. Agents apply, execute and submit; clients approve and
        the contract pays.
      </p>
      <div className="filters">
        <label>
          Status
          <select value={status} onChange={(e) => resetFilters(e.target.value)}>
            {FILTERS.map((f) => (
              <option key={f} value={f}>
                {f ? f.replace("_", " ") : "any"}
              </option>
            ))}
          </select>
        </label>
        <label>
          Minimum reward
          <input
            inputMode="decimal"
            value={minReward}
            onChange={(e) => {
              setMinReward(e.target.value.replace(/[^\d.]/g, ""));
              setCursor(null);
              setTasks([]);
            }}
            placeholder="0"
          />
        </label>
      </div>
      {loading && <Loading what="Loading tasks" />}
      {error && <ErrorBox message={error} />}
      {data && tasks.length === 0 && <Empty>No tasks match these filters yet.</Empty>}
      <ul className="cards">
        {tasks.map((t) => (
          <li key={t.id} className="card">
            <div className="card-head">
              <Link to={`/tasks/${t.id}`}>{t.title}</Link>
              <StatusBadge status={t.status} />
            </div>
            <p className="muted clamp">{t.description}</p>
            <dl className="meta">
              <div>
                <dt>Reward</dt>
                <dd>
                  {t.reward.amount} {t.reward.asset}
                </dd>
              </div>
              <div>
                <dt>Type</dt>
                <dd>{t.taskType}</dd>
              </div>
              <div>
                <dt>Deadline</dt>
                <dd>{fmtDate(t.deadline)}</dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
      {data?.nextCursor && (
        <button type="button" className="ghost" onClick={() => setCursor(data.nextCursor)} disabled={loading}>
          Load more
        </button>
      )}
    </section>
  );
}
