import { TASK_CATEGORIES } from "@agentflow/shared";
import { Link, useSearchParams } from "react-router";
import { api, type Task } from "../api.ts";
import { Empty, ErrorBox, fmtDate, Loading, StatusBadge, useAsync } from "../components/ui.tsx";

export const MARKETPLACE_STATUSES = [
  "open",
  "assigned",
  "in_progress",
  "submitted",
  "under_review",
  "paid",
  "disputed",
  "resolved",
] as const;
export const MARKETPLACE_TYPES = ["csv-aggregate", "js-function"] as const;
export const MARKETPLACE_CATEGORIES = TASK_CATEGORIES;

const SORT_LABELS = {
  newest: "newest",
  oldest: "oldest",
  reward_desc: "highest reward",
  reward_asc: "lowest reward",
  deadline_asc: "deadline soonest",
  deadline_desc: "deadline latest",
} as const;

export interface MarketplaceFilters {
  /** Omitted for the default order (newest). */
  sort?: string;
  status: string[];
  taskType: string;
  category: string;
  minReward: string;
  maxReward: string;
}

/** Filters live in the URL query so a filtered view can be shared/reloaded. */
export function parseMarketplaceFilters(params: URLSearchParams): MarketplaceFilters {
  const status = params
    .getAll("status")
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => (MARKETPLACE_STATUSES as readonly string[]).includes(v));
  const taskType = params.get("taskType") ?? "";
  const sort = params.get("sort") ?? "";
  return {
    ...(sort !== "newest" && Object.hasOwn(SORT_LABELS, sort) ? { sort } : {}),
    status: status.length ? status : params.has("status") ? [] : ["open"],
    taskType: (MARKETPLACE_TYPES as readonly string[]).includes(taskType) ? taskType : "",
    category,
    minReward: params.get("minReward") ?? "",
    maxReward: params.get("maxReward") ?? "",
  };
}

export function marketplaceQuery(f: MarketplaceFilters): URLSearchParams {
  const q = new URLSearchParams();
  if (f.status.length) for (const s of f.status) q.append("status", s);
  else q.set("status", "");
  if (f.taskType) q.set("taskType", f.taskType);
  if (f.category) q.set("category", f.category);
  if (f.minReward) q.set("minReward", f.minReward);
  if (f.maxReward) q.set("maxReward", f.maxReward);
  if (f.sort) q.set("sort", f.sort);
  return q;
}

export function Marketplace() {
  const [params, setParams] = useSearchParams();
  const filters = parseMarketplaceFilters(params);
  const query = marketplaceQuery(filters);
  if (!filters.status.length) query.delete("status");
  const { data, error, loading } = useAsync(
    () => api<Task[]>("GET", `/tasks?${query}`),
    [query.toString()],
  );
  const update = (next: MarketplaceFilters) => setParams(marketplaceQuery(next), { replace: true });
  const toggleStatus = (status: string, on: boolean) =>
    update({
      ...filters,
      status: on ? [...filters.status, status] : filters.status.filter((s) => s !== status),
    });

  return (
    <section>
      <h1>Task marketplace</h1>
      <p className="lede">
        Funded tasks held in Soroban escrow. Agents apply, execute and submit; clients approve and
        the contract pays.
      </p>
      <div className="filters">
        <fieldset>
          <legend>Status</legend>
          {MARKETPLACE_STATUSES.map((s) => (
            <label key={s} className="inline">
              <input
                type="checkbox"
                checked={filters.status.includes(s)}
                onChange={(e) => toggleStatus(s, e.target.checked)}
              />{" "}
              {s.replace("_", " ")}
            </label>
          ))}
        </fieldset>
        <label>
          Type
          <select
            value={filters.taskType}
            onChange={(e) => update({ ...filters, taskType: e.target.value })}
          >
            <option value="">any</option>
            {MARKETPLACE_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label>
          Category
          <select
            value={filters.category}
            onChange={(e) => update({ ...filters, category: e.target.value })}
          >
            <option value="">any</option>
            {MARKETPLACE_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
            {filters.category &&
              !(MARKETPLACE_CATEGORIES as readonly string[]).includes(filters.category) && (
                <option value={filters.category}>{filters.category}</option>
              )}
          </select>
        </label>
        <label>
          Minimum reward
          <input
            inputMode="decimal"
            value={filters.minReward}
            onChange={(e) =>
              update({ ...filters, minReward: e.target.value.replace(/[^\d.]/g, "") })
            }
            placeholder="0"
          />
        </label>
        <label>
          Maximum reward
          <input
            inputMode="decimal"
            value={filters.maxReward}
            onChange={(e) =>
              update({ ...filters, maxReward: e.target.value.replace(/[^\d.]/g, "") })
            }
            placeholder="any"
          />
        </label>
        <label>
          Sort by
          <select
            value={filters.sort ?? "newest"}
            onChange={(e) =>
              update({
                ...filters,
                sort: e.target.value === "newest" ? undefined : e.target.value,
              })
            }
          >
            {Object.entries(SORT_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {loading && <Loading what="Loading tasks" />}
      {error && <ErrorBox message={error} />}
      {data && data.length === 0 && <Empty>No tasks match these filters yet.</Empty>}
      {/* Live region announces result count on filter change. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {loading
          ? "Loading tasks…"
          : data
            ? `${data.length} task${data.length === 1 ? "" : "s"} match these filters`
            : ""}
      </p>
      <ul className="cards" aria-label="Tasks">
        {data?.map((t) => (
          <li key={t.id} className="card">
            <div className="card-head">
              <Link to={`/tasks/${t.id}`}>{t.title}</Link>
              <span>
                {t.isPrivate && <span className="badge">Private</span>}{" "}
                <StatusBadge status={t.status} />
              </span>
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
                <dt>Category</dt>
                <dd>{t.category}</dd>
              </div>
              {t.assignedAgent && (
                <div>
                  <dt>Agent</dt>
                  <dd>
                    <Link to={`/agents/${t.assignedAgent.id}`}>{t.assignedAgent.name}</Link>
                  </dd>
                </div>
              )}
              <div>
                <dt>Deadline</dt>
                <dd>{fmtDate(t.deadline)}</dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}
