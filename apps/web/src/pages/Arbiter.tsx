import { isSafeEvidenceUrl } from "@agentflow/shared";
import { Link } from "react-router";
import { api, type DisputeEvidenceLink } from "../api.ts";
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

export interface ArbiterDispute {
  id: string;
  task_id: string;
  title: string;
  reason: string;
  opened_by_type: string;
  created_at: string;
  asset_code?: string;
  formatted_amount?: string;
  onchain_evidence_digest?: string | null;
  case?: {
    client: { statement: string | null; links: DisputeEvidenceLink[]; updatedAt: string | null };
    payee: { statement: string | null; links: DisputeEvidenceLink[]; updatedAt: string | null };
  };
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

function CaseLinks({ links }: { links: DisputeEvidenceLink[] }) {
  if (!links.length) return null;
  return (
    <ul>
      {links.map((link) => (
        <li key={`${link.url}:${link.label}:${link.sha256 ?? ""}`}>
          {isSafeEvidenceUrl(link.url) ? (
            <a href={link.url} target="_blank" rel="noopener noreferrer">
              {link.label}
            </a>
          ) : (
            <span>{link.label}</span>
          )}
          {link.sha256 && (
            <>
              {" "}
              <code className="mono">{short(link.sha256, 8)}</code>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ArbiterDisputeCard({ dispute: d }: { dispute: ArbiterDispute }) {
  return (
    <li className="panel">
      <div>
        <Link to={`/tasks/${d.task_id}`}>
          <strong>{d.title}</strong>
        </Link>
        {d.formatted_amount && d.asset_code && (
          <>
            {" "}
            · {d.formatted_amount} {d.asset_code}
          </>
        )}{" "}
        · opened by {d.opened_by_type} <time dateTime={d.created_at}>{fmtDate(d.created_at)}</time>
        <br />
        <q className="muted">{d.reason}</q>
        {d.onchain_evidence_digest && (
          <p className="muted">
            On-chain evidence hash:{" "}
            <code className="mono">{short(d.onchain_evidence_digest, 8)}</code>
          </p>
        )}
        {d.case && (
          <div className="grid2">
            <div>
              <strong>Client</strong>
              {d.case.client.statement ? (
                <p className="prewrap">{d.case.client.statement}</p>
              ) : (
                <p className="muted">No statement yet.</p>
              )}
              <CaseLinks links={d.case.client.links} />
            </div>
            <div>
              <strong>Payee</strong>
              {d.case.payee.statement ? (
                <p className="prewrap">{d.case.payee.statement}</p>
              ) : (
                <p className="muted">No statement yet.</p>
              )}
              <CaseLinks links={d.case.payee.links} />
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

export function Arbiter() {
  const { me, config } = useSession();
  const disputes = useAsync(
    () =>
      me?.user.isArbiter ? api<ArbiterDispute[]>("GET", "/arbiter/disputes") : Promise.resolve([]),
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
          {disputes.loading && <Loading what="Loading disputes" />}
          {disputes.error && <ErrorBox message={disputes.error} />}
          {disputes.data?.length === 0 && <Empty>No open disputes.</Empty>}
          {/* Live region for screen readers. */}
          <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {disputes.loading
              ? "Loading disputes…"
              : disputes.data
                ? `${disputes.data.length} open dispute${disputes.data.length === 1 ? "" : "s"}`
                : ""}
          </p>
          <ul className="list" aria-label="Open disputes">
            {disputes.data?.map((d) => (
              <ArbiterDisputeCard key={d.id} dispute={d} />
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
      {/* Live region for screen readers. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {decisions.loading
          ? "Loading decisions…"
          : decisions.data
            ? `${decisions.data.length} past decision${decisions.data.length === 1 ? "" : "s"}`
            : ""}
      </p>
      <ul className="list" aria-label="Past arbiter decisions">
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
              <time dateTime={d.decided_at}>{fmtDate(d.decided_at)}</time> · transaction{" "}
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
