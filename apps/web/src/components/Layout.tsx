import type { TaskNotification } from "@agentflow/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Outlet } from "react-router";
import { api } from "../api.ts";
import { useInstallPrompt, useOnlineStatus } from "../pwa.ts";
import { useSession } from "../session.tsx";
import { ErrorBox, short } from "./ui.tsx";

export function Layout() {
  const { me, signIn, signOut, config, configError } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const online = useOnlineStatus();
  const { canInstall, install } = useInstallPrompt();
  // The skip link target — keyboard users land here with one keypress.
  const mainRef = useRef<HTMLElement>(null);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      await signIn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header className="topbar">
        <NavLink to="/" className="brand">
          AgentFlow
        </NavLink>
        <nav aria-label="Main">
          <NavLink to="/">Marketplace</NavLink>
          <NavLink to="/agents">Agents</NavLink>
          {me && <NavLink to="/tasks/new">Post a task</NavLink>}
          {me && <NavLink to="/dashboard">Dashboard</NavLink>}
          {me?.user.isArbiter && <NavLink to="/arbiter">Disputes</NavLink>}
        </nav>
        {canInstall && (
          <button type="button" className="ghost" onClick={() => void install()}>
            Install app
          </button>
        )}
        <section className="wallet" aria-label="Wallet connection">
          {me ? (
            <>
              <NotificationBell key={me.user.id} />
              <span className="mono" title={me.user.address}>
                {short(me.user.address)}
              </span>
              <button type="button" className="ghost" onClick={signOut}>
                Sign out
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={connect}
              disabled={busy || !config}
              aria-busy={busy}
              aria-describedby={error ? "wallet-error" : undefined}
            >
              {busy ? "Check your wallet…" : "Connect wallet"}
            </button>
          )}
        </section>
      </header>
      <main id="main-content" ref={mainRef} tabIndex={-1}>
        {!online && (
          <div className="alert" role="status">
            You're offline. Showing cached read-only pages; data will refresh when you reconnect.
          </div>
        )}
        {/* Config and wallet errors sit above page content so they are
            encountered first by sequential keyboard navigation. */}
        {configError && <ErrorBox message={configError} id="config-error" />}
        {error && <ErrorBox message={error} id="wallet-error" />}
        {config && !config.network.includes("Test SDF") && (
          <div className="alert error">
            This deployment is not on Stellar testnet. Do not use real funds.
          </div>
        )}
        <Outlet />
      </main>
      <footer>Testnet MVP. The escrow contract has not been independently audited.</footer>
    </>
  );
}

export function NotificationBell() {
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<TaskNotification[] | null>(null);
  const [error, setError] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++version.current;
    try {
      const [unread, page] = await Promise.all([
        api<{ count: number }>("GET", "/notifications/unread-count"),
        open ? api<{ items: TaskNotification[] }>("GET", "/notifications?limit=20") : null,
      ]);
      if (request !== version.current) return;
      setCount(unread.count);
      if (page) setItems(page.items);
      setError(false);
    } catch {
      if (request === version.current) setError(true);
    }
  }, [open]);
  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (open && e.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    window.addEventListener("keydown", handleEscape);
    void refresh();
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener("agentflow:changed", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("keydown", handleEscape);
      version.current++;
      window.clearInterval(timer);
      window.removeEventListener("agentflow:changed", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh, open]);
  const mark = async (id?: string) => {
    try {
      await api("POST", id ? `/notifications/${id}/read` : "/notifications/read-all");
    } catch {
      setError(true);
    }
  };
  return (
    <div>
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? "notification-panel" : undefined}
        aria-label={`${count} unread notifications`}
        onClick={() => {
          setOpen(!open);
          setItems(null);
        }}
      >
        <span aria-hidden="true">&#128276;</span> {count}
      </button>
      {open && (
        <NotificationPanel
          items={items}
          error={error}
          retry={refresh}
          mark={mark}
          close={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </div>
  );
}
export function NotificationPanel({
  items,
  error,
  retry,
  mark,
  close,
}: {
  items: TaskNotification[] | null;
  error: boolean;
  retry: () => void;
  mark: (id?: string) => void;
  close: () => void;
}) {
  return (
    <section
      id="notification-panel"
      aria-label="Notifications"
      style={{
        position: "fixed",
        top: "4rem",
        right: "1rem",
        width: "min(24rem, 92vw)",
        maxHeight: "70vh",
        overflow: "auto",
        zIndex: 20,
        padding: "1rem",
        background: "Canvas",
        color: "CanvasText",
        border: "1px solid currentColor",
        borderRadius: "0.75rem",
        boxShadow: "0 8px 30px #0002",
      }}
    >
      <h2>Notifications</h2>
      <button type="button" onClick={close}>
        Close
      </button>
      <button type="button" onClick={() => mark()}>
        Mark all read
      </button>
      <NavLink to="/settings/notifications" onClick={close}>
        Settings
      </NavLink>
      {error ? (
        <p role="alert">
          Could not update notifications.{" "}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </p>
      ) : items === null ? (
        <p role="status">Loading notifications...</p>
      ) : items.length === 0 ? (
        <p>No notifications yet.</p>
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.id} style={{ paddingBlock: "0.6rem" }}>
              <NavLink
                to={`/tasks/${item.taskId}`}
                onClick={() => {
                  if (!item.readAt) mark(item.id);
                  close();
                }}
              >
                {item.title} &mdash; {item.body}
              </NavLink>
              {!item.readAt && (
                <button type="button" onClick={() => mark(item.id)}>
                  Mark read
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
