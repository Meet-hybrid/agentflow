"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ESCROW, EXPLORER, REVIEW_WINDOW_SECONDS, short, XLM } from "../network";
import {
  balance,
  type Call,
  ChainError,
  friendbot,
  ledgerTime,
  readTask,
  recentEvents,
  type Sighting,
  send,
} from "./chain";
import {
  ACTION_LABEL,
  type Action,
  describe,
  formatXlm,
  fundProblem,
  isAccount,
  isTaskId,
  offersFor,
  roleOf,
  type Task,
  toHex,
  wait,
  xlmToStroops,
} from "./logic";

type Entry = { id: number; time: string; text: string; hash?: string; error?: boolean };
const UNITS = { minutes: 60, hours: 3_600, days: 86_400 } as const;
type Unit = keyof typeof UNITS;

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "Unknown error";

async function sha256(text: string): Promise<string> {
  return toHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
  );
}

export default function TasksPage() {
  const [account, setAccount] = useState<string | null>(null);
  const [xlm, setXlm] = useState<bigint | null>(null);
  const [log, setLog] = useState<Entry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const [amount, setAmount] = useState("5");
  const [deadline, setDeadline] = useState("1");
  const [unit, setUnit] = useState<Unit>("hours");

  const [lookup, setLookup] = useState("");
  const [taskId, setTaskId] = useState<string | null>(null);
  const [task, setTask] = useState<Task | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [payee, setPayee] = useState("");
  const [work, setWork] = useState("");

  const [events, setEvents] = useState<Sighting[] | null>(null);

  const push = useCallback((text: string, extra: Partial<Entry> = {}) => {
    setLog((entries) => [
      { id: Date.now() + Math.random(), time: new Date().toLocaleTimeString(), text, ...extra },
      ...entries,
    ]);
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshBalance = useCallback(async (who: string) => {
    setXlm(await balance(who, XLM).catch(() => null));
  }, []);

  const loadEvents = useCallback(async () => {
    try {
      setEvents(await recentEvents());
    } catch (cause) {
      push(`Could not read recent activity: ${message(cause)}`, { error: true });
      setEvents([]);
    }
  }, [push]);

  useEffect(() => {
    void loadEvents();
    void ledgerTime().then(setNow, () => undefined);
  }, [loadEvents]);

  const open = useCallback(
    async (id: string) => {
      const clean = id.trim().toLowerCase();
      if (!isTaskId(clean)) {
        push("A task id is 64 hexadecimal characters.", { error: true });
        return;
      }
      setBusy("open");
      try {
        const [found, time] = await Promise.all([readTask(clean), ledgerTime()]);
        setNow(time);
        setTask(found);
        setTaskId(found ? clean : null);
        setLookup(clean);
        if (!found) push(`No task ${short(clean)} on this contract.`, { error: true });
      } catch (cause) {
        push(`Could not read the task: ${message(cause)}`, { error: true });
      } finally {
        setBusy(null);
      }
    },
    [push],
  );

  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("task");
    if (fromUrl) void open(fromUrl);
  }, [open]);

  async function connect() {
    setBusy("connect");
    try {
      const { connect: connectWallet } = await import("./wallet");
      const address = await connectWallet();
      setAccount(address);
      push(`Connected ${short(address)}.`);
      await refreshBalance(address);
    } catch (cause) {
      push(message(cause), { error: true });
    } finally {
      setBusy(null);
    }
  }

  async function fund() {
    if (!account) return;
    setBusy("friendbot");
    try {
      await friendbot(account);
      push("Friendbot sent testnet XLM.");
      await refreshBalance(account);
    } catch (cause) {
      push(message(cause), { error: true });
    } finally {
      setBusy(null);
    }
  }

  async function run(label: string, call: Call, after?: string) {
    if (!account) return;
    setBusy(call.fn);
    try {
      const { sign } = await import("./wallet");
      const hash = await send(account, call, (xdr) => sign(xdr, account));
      push(label, { hash });
      await refreshBalance(account);
      await open(after ?? call.taskId);
      void loadEvents();
    } catch (cause) {
      push(cause instanceof ChainError ? cause.message : `${label} failed: ${message(cause)}`, {
        error: true,
      });
    } finally {
      setBusy(null);
    }
  }

  const deadlineSeconds = Number(deadline) * UNITS[unit];
  const problem = fundProblem(amount, deadlineSeconds);

  async function createTask() {
    if (!account || problem) return;
    const id = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const time = await ledgerTime().catch(() => now);
    await run(
      `Funded task ${short(id)} with ${amount} XLM.`,
      {
        fn: "fund",
        taskId: id,
        client: account,
        token: XLM,
        amount: xlmToStroops(amount),
        deadline: time + deadlineSeconds,
      },
      id,
    );
  }

  async function act(action: Action) {
    if (!account || !taskId) return;
    switch (action) {
      case "assign":
        if (!isAccount(payee) || payee.trim() === account) {
          push("Enter the agent's G… address (not your own).", { error: true });
          return;
        }
        return run(`Assigned ${short(payee.trim())}.`, {
          fn: "assign",
          taskId,
          payee: payee.trim(),
        });
      case "submit": {
        if (!work.trim()) {
          push("Describe or link the work first.", { error: true });
          return;
        }
        const evidence = await sha256(work.trim());
        return run(`Submitted work (fingerprint ${evidence.slice(0, 12)}…).`, {
          fn: "submit",
          taskId,
          evidence,
        });
      }
      case "dispute":
        return run("Opened a dispute.", { fn: "dispute", taskId, by: account });
      default:
        return run(`${ACTION_LABEL[action]}: done.`, { fn: action, taskId });
    }
  }

  const offers = task ? offersFor(task, account, now) : [];

  const tasks = useMemo(() => {
    const latest = new Map<string, Sighting & { client?: string; payee?: string }>();
    for (const e of events ?? []) {
      const known = latest.get(e.taskId);
      latest.set(e.taskId, {
        ...(known ?? e),
        client: known?.client ?? e.client,
        payee: known?.payee ?? e.payee,
      });
    }
    return [...latest.values()];
  }, [events]);
  const mine = account ? tasks.filter((t) => t.client === account || t.payee === account) : [];

  return (
    <main className="site-container app-page">
      <h1 className="page-title">Run a task</h1>
      <p className="page-sub">
        Fund a task, assign an agent, submit work and get paid, against the AgentFlow escrow on
        Stellar testnet. Everything is signed in your Freighter wallet; this page has no server and
        never sees a key. Contract{" "}
        <a className="mono-link break" href={`${EXPLORER}/contract/${ESCROW}`}>
          {ESCROW}
        </a>
      </p>

      <section className="card">
        <h2 className="card-title">Wallet</h2>
        {account ? (
          <div className="row">
            <span className="mono break">{account}</span>
            <span className="muted">{xlm === null ? "" : formatXlm(xlm)}</span>
            <button type="button" className="btn" disabled={!!busy} onClick={() => void fund()}>
              {busy === "friendbot" ? "Asking Friendbot…" : "Get testnet XLM"}
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!!busy}
              onClick={() => void connect()}
            >
              {busy === "connect" ? "Connecting…" : "Connect Freighter"}
            </button>
            <p className="note">
              Install <a href="https://freighter.app">Freighter</a> and switch it to Testnet. You
              can look up tasks without a wallet.
            </p>
          </>
        )}
      </section>

      <div className="two-col">
        <section className="card">
          <h2 className="card-title">Post a task</h2>
          <label className="field">
            Reward (XLM)
            <input className="input" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="field">
            Agent must submit within
            <span className="row">
              <input
                className="input"
                value={deadline}
                onChange={(e) => setDeadline(e.target.value)}
                inputMode="numeric"
              />
              <select
                className="input"
                value={unit}
                onChange={(e) => setUnit(e.target.value as Unit)}
              >
                {Object.keys(UNITS).map((u) => (
                  <option key={u}>{u}</option>
                ))}
              </select>
            </span>
          </label>
          {problem && <p className="notice notice-error">{problem}</p>}
          <button
            type="button"
            className="btn btn-primary"
            disabled={!account || !!problem || !!busy}
            onClick={() => void createTask()}
          >
            {busy === "fund" ? "Funding… confirm in your wallet" : "Fund task"}
          </button>
          <p className="note">
            The reward moves from your wallet into the escrow in the same transaction. Reviews on
            new tasks last {REVIEW_WINDOW_SECONDS / 60} minutes. Describe the task to your agent
            however you like; only its id and money live on-chain.
          </p>
        </section>

        <section className="card">
          <h2 className="card-title">Find a task</h2>
          <label className="field">
            Task id
            <input
              className="input mono"
              value={lookup}
              onChange={(e) => setLookup(e.target.value)}
              placeholder="64 hexadecimal characters"
            />
          </label>
          <button type="button" className="btn" disabled={!!busy} onClick={() => void open(lookup)}>
            {busy === "open" ? "Reading…" : "Open"}
          </button>
          {account && (
            <TaskList
              title="Your tasks"
              items={mine}
              empty="None in the last few days."
              onOpen={open}
              you={account}
            />
          )}
        </section>
      </div>

      {task && taskId && (
        <section className="card">
          <div className="row spread">
            <h2 className="card-title">Task {short(taskId)}</h2>
            <span className="badge">{task.state}</span>
          </div>
          <p>{describe(task, now)}</p>
          <p className="muted">{roleOf(task, account)}</p>
          <dl className="facts">
            <Fact label="Task id">
              <span className="mono break">{taskId}</span>{" "}
              <button
                type="button"
                className="link-button"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(`${location.origin}/tasks?task=${taskId}`)
                    .then(() => push("Link to this task copied."))
                }
              >
                copy link
              </button>
            </Fact>
            <Fact label="Reward">{formatXlm(task.amount)}</Fact>
            <Fact label="Client">
              <Who value={task.client} you={account} />
            </Fact>
            <Fact label="Agent">
              {task.payee ? <Who value={task.payee} you={account} /> : "Not assigned"}
            </Fact>
            <Fact label="Deadline">
              {new Date(task.deadline * 1000).toLocaleString()}{" "}
              {["Funded", "Assigned", "Submitted"].includes(task.state) && (
                <span className="muted">
                  ({task.deadline > now ? wait(task.deadline - now) : "passed"})
                </span>
              )}
            </Fact>
            <Fact label="Review window">{Math.round(task.reviewWindow / 60)} minutes</Fact>
            {task.evidence && (
              <Fact label="Work fingerprint">
                <span className="mono break">{task.evidence}</span>
              </Fact>
            )}
            {task.rejections > 0 && <Fact label="Rejections">{task.rejections}</Fact>}
            <Fact label="Arbiter">
              <Who value={task.arbiter} you={account} />
            </Fact>
          </dl>

          {offers.length > 0 && (
            <div className="actions">
              {offers.some((o) => o.action === "assign" && o.ready) && (
                <label className="field">
                  Agent's payout address
                  <input
                    className="input mono"
                    value={payee}
                    onChange={(e) => setPayee(e.target.value)}
                    placeholder="G…"
                  />
                </label>
              )}
              {offers.some((o) => o.action === "submit" && o.ready) && (
                <label className="field">
                  Your work: a link, or the text itself
                  <textarea
                    className="input textarea"
                    value={work}
                    onChange={(e) => setWork(e.target.value)}
                  />
                  <span className="hint">
                    Only its sha256 fingerprint goes on-chain. Send the work itself to the client.
                  </span>
                </label>
              )}
              <div className="row">
                {offers.map((offer) => (
                  <button
                    type="button"
                    key={offer.action}
                    className={
                      offer.action === "approve" || offer.action === "claim"
                        ? "btn btn-primary"
                        : "btn"
                    }
                    disabled={!offer.ready || !!busy}
                    title={offer.why}
                    onClick={() => void act(offer.action)}
                  >
                    {busy === offer.action ? "Confirm in your wallet…" : ACTION_LABEL[offer.action]}
                  </button>
                ))}
              </div>
              {offers
                .filter((o) => !o.ready && o.why)
                .map((o) => (
                  <p key={o.action} className="hint">
                    {ACTION_LABEL[o.action]}: {o.why}.
                  </p>
                ))}
            </div>
          )}
          {task.state === "Disputed" && (
            <p className="note">Only the arbiter ({short(task.arbiter)}) can resolve a dispute.</p>
          )}
        </section>
      )}

      <section className="card">
        <div className="row spread">
          <h2 className="card-title">Recent tasks on the contract</h2>
          <button type="button" className="link-button" onClick={() => void loadEvents()}>
            Refresh
          </button>
        </div>
        {events === null ? (
          <p className="muted">Reading the last few days of contract activity…</p>
        ) : (
          <TaskList
            items={tasks}
            empty="No activity in the last few days."
            onOpen={open}
            you={account}
          />
        )}
        <p className="hint">
          Stellar RPC keeps about seven days of events; older tasks open by id.
        </p>
      </section>

      <section className="card">
        <h2 className="card-title">Activity</h2>
        <div className="log">
          {log.length === 0 ? (
            <p className="muted">Nothing yet.</p>
          ) : (
            log.map((entry) => (
              <p key={entry.id} className={entry.error ? "log-line log-error" : "log-line"}>
                <span className="muted">[{entry.time}] </span>
                {entry.text}
                {entry.hash && (
                  <>
                    {" "}
                    <a className="mono-link" href={`${EXPLORER}/tx/${entry.hash}`}>
                      view transaction
                    </a>
                  </>
                )}
              </p>
            ))
          )}
        </div>
      </section>
    </main>
  );
}

function TaskList(props: {
  title?: string;
  items: Array<Sighting & { client?: string; payee?: string }>;
  empty: string;
  you: string | null;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="task-list">
      {props.title && <h3 className="subcard-title">{props.title}</h3>}
      {props.items.length === 0 ? (
        <p className="muted">{props.empty}</p>
      ) : (
        <ul>
          {props.items.map((item) => (
            <li key={item.taskId}>
              <button
                type="button"
                className="link-button mono"
                onClick={() => props.onOpen(item.taskId)}
              >
                {short(item.taskId)}
              </button>
              <span className="muted">
                {item.event}
                {props.you && item.client === props.you ? " · you are the client" : ""}
                {props.you && item.payee === props.you ? " · you are the agent" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Who({ value, you }: { value: string; you: string | null }) {
  return (
    <>
      <a className="mono-link break" href={`${EXPLORER}/account/${value}`}>
        {value}
      </a>
      {value === you && <span className="muted"> (you)</span>}
    </>
  );
}
