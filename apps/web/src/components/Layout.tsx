import { useRef, useState } from "react";
import { NavLink, Outlet } from "react-router";
import { useSession } from "../session.tsx";
import { ErrorBox, short } from "./ui.tsx";

export function Layout() {
  const { me, signIn, signOut, config, configError } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
      {/* Skip navigation: visible on focus only (styled in CSS). */}
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <header className="topbar">
        <NavLink to="/" className="brand">
          AgentFlow
        </NavLink>
        <nav aria-label="Main navigation">
          <NavLink to="/">Marketplace</NavLink>
          <NavLink to="/agents">Agents</NavLink>
          {me && <NavLink to="/tasks/new">Post a task</NavLink>}
          {me && <NavLink to="/dashboard">Dashboard</NavLink>}
          {me?.user.isArbiter && <NavLink to="/arbiter">Disputes</NavLink>}
        </nav>
        <section className="wallet" aria-label="Wallet connection">
          {me ? (
            <>
              <span className="mono" title={me.user.address}>
                <span className="sr-only">Connected: </span>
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
              {busy ? "Check your wallet…" : "Connect Freighter"}
            </button>
          )}
        </section>
      </header>

      <main id="main-content" ref={mainRef} tabIndex={-1}>
        {/* Config and wallet errors sit above page content so they are
            encountered first by sequential keyboard navigation. */}
        {configError && <ErrorBox message={configError} id="config-error" />}
        {error && <ErrorBox message={error} id="wallet-error" />}
        {config && !config.network.includes("Test SDF") && (
          <div className="alert error" role="alert">
            This deployment is not on Stellar testnet. Do not use real funds.
          </div>
        )}
        <Outlet />
      </main>

      <footer>Testnet MVP. The escrow contract has not been independently audited.</footer>
    </>
  );
}
