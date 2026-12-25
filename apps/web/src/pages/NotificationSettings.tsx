import type { NotificationPreferences, NotificationType } from "@agentflow/shared";
import { type FormEvent, useState } from "react";
import { api } from "../api.ts";
import { Empty, ErrorBox, Loading, useAsync } from "../components/ui.tsx";
import { useSession } from "../session.tsx";

const LABELS: Record<NotificationType, string> = {
  created: "Task created",
  funded: "Task funded",
  deadline_extended: "Deadline extended",
  application: "New application",
  assignment: "Task assigned",
  submission: "Work submitted",
  rejection: "Work rejected",
  payment: "Payment released",
  refund: "Task refunded",
  dispute_opened: "Dispute opened",
  dispute_resolved: "Dispute resolved",
  chain_failed: "Transaction failed",
  chain_expired: "Transaction expired",
};

export function NotificationSettings() {
  const { me } = useSession();
  if (!me) return <Empty>Connect your wallet to change your notifications.</Empty>;
  return <Settings key={me.user.id} />;
}

function Settings() {
  const { data, error, reload } = useAsync(
    () => api<NotificationPreferences>("GET", "/notifications/preferences"),
    [],
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const run = async (method: string, path: string, body: unknown, done: string) => {
    setBusy(true);
    setFailure(null);
    setStatus("");
    try {
      await api(method, path, body);
      setStatus(done);
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      await reload();
      setBusy(false);
    }
  };
  return (
    <>
      <h1>Notification settings</h1>
      {failure && <ErrorBox message={failure} />}
      <p role="status" className="muted">
        {status}
      </p>
      {error ? (
        <ErrorBox message={error} />
      ) : data ? (
        <NotificationSettingsForm
          settings={data}
          busy={busy}
          onToggle={(type, change) =>
            void run("PUT", "/notifications/preferences", { type, ...change }, "Saved.")
          }
          onSetEmail={(address) =>
            void run("PUT", "/notifications/email", { address }, "Confirmation code sent.")
          }
          onVerify={(code) =>
            void run("POST", "/notifications/email/verify", { code }, "Email confirmed.")
          }
          onRemoveEmail={() =>
            void run("DELETE", "/notifications/email", undefined, "Email removed.")
          }
        />
      ) : (
        <Loading what="Loading notification settings" />
      )}
    </>
  );
}

export function NotificationSettingsForm({
  settings,
  busy = false,
  onToggle,
  onSetEmail,
  onVerify,
  onRemoveEmail,
}: {
  settings: NotificationPreferences;
  busy?: boolean;
  onToggle: (type: NotificationType, change: { inApp?: boolean; email?: boolean }) => void;
  onSetEmail: (address: string) => void;
  onVerify: (code: string) => void;
  onRemoveEmail: () => void;
}) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const { email, emailAvailable, preferences } = settings;
  const submit = (action: () => void) => (e: FormEvent) => {
    e.preventDefault();
    action();
  };
  return (
    <>
      <section className="panel" aria-labelledby="email-heading">
        <h2 id="email-heading">Email</h2>
        {email && (
          <p>
            {email.address} ({email.verified ? "confirmed" : "not confirmed yet"}){" "}
            <button type="button" className="ghost" disabled={busy} onClick={onRemoveEmail}>
              Remove email
            </button>
          </p>
        )}
        {email && !email.verified && (
          <form onSubmit={submit(() => onVerify(code.trim()))}>
            <label htmlFor="email-code">Confirmation code</label>
            <input
              id="email-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              required
              maxLength={32}
            />
            <button type="submit" disabled={busy}>
              Confirm email
            </button>
          </form>
        )}
        {emailAvailable ? (
          <form onSubmit={submit(() => onSetEmail(address.trim()))}>
            <label htmlFor="email-address">{email ? "Use another address" : "Email address"}</label>
            <input
              id="email-address"
              type="email"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              autoComplete="email"
              required
              maxLength={254}
            />
            <button type="submit" disabled={busy}>
              Send confirmation code
            </button>
          </form>
        ) : (
          <p className="muted">Email notifications are not set up on this site.</p>
        )}
      </section>
      <section className="panel" aria-labelledby="events-heading">
        <h2 id="events-heading">Events</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">In app</th>
                <th scope="col">Email</th>
              </tr>
            </thead>
            <tbody>
              {preferences.map((p) => (
                <tr key={p.type}>
                  <th scope="row">{LABELS[p.type]}</th>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`${LABELS[p.type]} in app`}
                      checked={p.inApp}
                      disabled={busy}
                      onChange={(e) => onToggle(p.type, { inApp: e.target.checked })}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`${LABELS[p.type]} by email`}
                      checked={p.email}
                      disabled={busy || !email?.verified}
                      onChange={(e) => onToggle(p.type, { email: e.target.checked })}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
