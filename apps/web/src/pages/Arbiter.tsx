import { Link } from "react-router";
import { api } from "../api.ts";
import {
  Empty,
  ErrorBox,
  ExplorerLink,
  fmtDate,
  Loading,
  short,
  useAsync,
} from "../components/ui.tsx";
import { useSession } from "../session.tsx";

interface Dispute {
  id: string;
  task_id: string;
  title: string;
  reason: string;
  opened_by_type: string;
  created_at: string;
}

export interface ArbiterDecision {
  id: string;
  task_id: string | null;
  task_title: string | null;
  arbiter_address: string;
  payee_bps: number;
  ledger: number;
  tx_hash: string;
  decided_at: string;
}

export function Arbiter() {
  const { me, config } = useSession();
  const disputes = useAsync(
    () => (me?.user.isArbiter ? api<Dispute[]>("GET", "/arbiter/disputes") : Promise.resolve([])),
    [me?.user.isArbiter],
  );
  const decisions = useAsync(() => api<ArbiterDecision[]>("GET", "/arbiter/decisions"), []);
  return (
    <section>
      <h1>Arbiter</h1>
      {me?.user.isArbiter ? (
        <>
          <h2>Open disputes</h2>
          <p className="lede">
            Rule against the task's acceptance criteria, the submitted output and the platform's
            verification report. A ruling splits the escrow between agent and client; it is final.
          </p>
          {disputes.loading && <Loading />}
          {disputes.error && <ErrorBox message={disputes.error} />}
          {disputes.data?.length === 0 && <Empty>No open disputes.</Empty>}
          <ul className="list">
            {disputes.data?.map((d) => (
              <li key={d.id}>
                <span>
                  <Link to={`/tasks/${d.task_id}`}>{d.title}</Link> · opened by {d.opened_by_type}{" "}
                  {fmtDate(d.created_at)}
                  <br />
                  <q className="muted">{d.reason}</q>
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>Only the configured arbiter can see the dispute queue.</p>
      )}
      <h2>Past decisions</h2>
      {decisions.loading && <Loading what="Loading decisions" />}
      {decisions.error && <ErrorBox message={decisions.error} />}
      {decisions.data?.length === 0 && <Empty>No arbiter decisions recorded yet.</Empty>}
      <ul className="list">
        {decisions.data?.map((d) => (
          <li key={d.id}>
            <span>
              {d.task_id ? (
                <Link to={`/tasks/${d.task_id}`}>{d.task_title ?? "Task"}</Link>
              ) : (
                "Task"
              )}{" "}
              · agent received {d.payee_bps / 100}% · arbiter{" "}
              <span className="mono">{short(d.arbiter_address)}</span> · ledger {d.ledger} ·{" "}
              {fmtDate(d.decided_at)} · transaction{" "}
              {config ? (
                <ExplorerLink kind="tx" id={d.tx_hash} network={config.network} />
              ) : (
                <span className="mono">{short(d.tx_hash, 8)}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
