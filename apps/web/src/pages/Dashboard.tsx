import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import {
  type AccountDeletionBlocker,
  type AccountExport,
  ApiError,
  acceptTeamMembership,
  addTeamMember,
  api,
  confirmAccountDeletion,
  createTeam,
  deleteTeam,
  exportAccount,
  getTeam,
  leaveTeam,
  listTeamAgents,
  listTeams,
  listTeamTasks,
  removeTeamMember,
  requestAccountDeletion,
  type Task,
  type TeamAgent,
  type TeamDetail,
  type TeamRole,
  type TeamSummary,
  transferTeamOwnership,
  updateTeamMemberRole,
} from "../api.ts";
import { Empty, ErrorBox, Loading, StatusBadge, short, useAsync } from "../components/ui.tsx";
import { useSession } from "../session.tsx";

export function TeamSwitcher({
  teams,
  selectedTeamId,
  onSelect,
  onAccept,
  loading = false,
  error = null,
}: {
  teams: TeamSummary[];
  selectedTeamId: string | null;
  onSelect: (teamId: string | null) => void;
  onAccept?: (teamId: string) => void;
  loading?: boolean;
  error?: string | null;
}) {
  const active = teams.filter((t) => t.myStatus === "active");
  const pending = teams.filter((t) => t.myStatus === "pending");

  return (
    <div className="panel">
      <div className="row" style={{ alignItems: "center", justifyContent: "space-between" }}>
        <strong>Workspace</strong>
        <label>
          <span className="muted">Active scope </span>
          <select
            aria-label="Workspace scope"
            value={selectedTeamId ?? ""}
            onChange={(e) => onSelect(e.target.value || null)}
          >
            <option value="">Personal</option>
            {active.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.myRole})
              </option>
            ))}
          </select>
        </label>
      </div>
      {loading && <Loading what="Loading teams" />}
      {error && <ErrorBox message={error} />}
      {!loading && !error && teams.length === 0 && (
        <Empty>You are not in any teams yet. Create one below to collaborate.</Empty>
      )}
      {pending.length > 0 && (
        <div>
          <p className="muted">Pending team memberships (accept to gain access):</p>
          <ul className="list">
            {pending.map((t) => (
              <li key={t.id}>
                <span>
                  <strong>{t.name}</strong> · role <code className="mono">{t.myRole}</code>
                </span>
                {onAccept && (
                  <button type="button" onClick={() => onAccept(t.id)}>
                    Accept
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function TeamMembersPanel({
  team,
  currentUserId,
  loading = false,
  error = null,
  denied = false,
  onAddMember,
  onChangeRole,
  onRemoveMember,
  onLeaveTeam,
  onTransferOwnership,
  onDeleteTeam,
}: {
  team: TeamDetail | null;
  currentUserId: string;
  loading?: boolean;
  error?: string | null;
  denied?: boolean;
  onAddMember?: (address: string, role: TeamRole) => void | Promise<void>;
  onChangeRole?: (userId: string, role: TeamRole) => void | Promise<void>;
  onRemoveMember?: (userId: string) => void | Promise<void>;
  onLeaveTeam?: () => void | Promise<void>;
  onTransferOwnership?: (userId: string) => void | Promise<void>;
  onDeleteTeam?: () => void | Promise<void>;
}) {
  const [address, setAddress] = useState("");
  const [role, setRole] = useState<TeamRole>("member");
  const [formError, setFormError] = useState<string | null>(null);

  if (loading) return <Loading what="Loading team details" />;
  if (denied) {
    return (
      <div className="alert error" role="alert">
        Access denied: you are not an active member of this team.
      </div>
    );
  }
  if (error) return <ErrorBox message={error} />;
  if (!team) return <Empty>Select a team to view its members and settings.</Empty>;

  const isOwner = team.myRole === "owner";

  const submitMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!onAddMember) return;
    setFormError(null);
    try {
      await onAddMember(address.trim(), role);
      setAddress("");
      setRole("member");
    } catch (err) {
      setFormError((err as Error).message);
    }
  };

  return (
    <div className="panel">
      <h3>
        {team.name} <span className="muted">({team.myRole})</span>
      </h3>
      {team.description && <p className="muted">{team.description}</p>}
      <ul className="list">
        {team.members.map((m) => (
          <li key={m.userId}>
            <span>
              <code className="mono">{short(m.address)}</code> · <strong>{m.role}</strong> ·{" "}
              <span className="muted">{m.status}</span>
            </span>
            <span className="row">
              {isOwner && onChangeRole && m.userId !== currentUserId && (
                <select
                  aria-label={`Role for ${m.address}`}
                  value={m.role}
                  onChange={(e) => onChangeRole(m.userId, e.target.value as TeamRole)}
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                  <option value="owner">owner</option>
                </select>
              )}
              {isOwner &&
                onTransferOwnership &&
                m.status === "active" &&
                m.userId !== currentUserId && (
                  <button type="button" onClick={() => onTransferOwnership(m.userId)}>
                    Make owner
                  </button>
                )}
              {isOwner && onRemoveMember && m.userId !== currentUserId && (
                <button type="button" onClick={() => onRemoveMember(m.userId)}>
                  Remove
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>

      {isOwner && onAddMember && (
        <form className="form" onSubmit={submitMember}>
          <h4>Add team member</h4>
          <div className="row">
            <label>
              Wallet address (G…)
              <input
                className="mono"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                required
                pattern="G[A-Z2-7]{55}"
                placeholder="G..."
              />
            </label>
            <label>
              Role
              <select value={role} onChange={(e) => setRole(e.target.value as TeamRole)}>
                <option value="member">member</option>
                <option value="admin">admin</option>
                <option value="owner">owner</option>
              </select>
            </label>
          </div>
          {formError && <ErrorBox message={formError} />}
          <button type="submit">Add member</button>
        </form>
      )}

      <div className="row">
        {onLeaveTeam && (
          <button type="button" onClick={() => onLeaveTeam()}>
            Leave team
          </button>
        )}
        {isOwner && onDeleteTeam && (
          <button type="button" onClick={() => onDeleteTeam()}>
            Delete team
          </button>
        )}
      </div>
    </div>
  );
}

export function Dashboard() {
  const { me, refreshMe } = useSession();
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [teamActionError, setTeamActionError] = useState<string | null>(null);
  const [newTeamName, setNewTeamName] = useState("");
  const [newTeamDesc, setNewTeamDesc] = useState("");
  const [teamNonce, setTeamNonce] = useState(0);

  const teams = useAsync(() => listTeams(), [me?.user.id, teamNonce]);
  const teamDetail = useAsync(
    () => (selectedTeamId ? getTeam(selectedTeamId) : Promise.resolve(null)),
    [selectedTeamId, teamNonce],
  );
  const tasks = useAsync(
    () =>
      selectedTeamId
        ? listTeamTasks(selectedTeamId)
        : api<Task[]>("GET", "/tasks?mine=client&limit=100"),
    [me?.user.id, selectedTeamId, teamNonce],
  );
  const teamAgents = useAsync(
    () => (selectedTeamId ? listTeamAgents(selectedTeamId) : Promise.resolve([] as TeamAgent[])),
    [selectedTeamId, teamNonce],
  );

  if (!me) return <p>Connect your wallet to see your dashboard.</p>;

  const bump = () => setTeamNonce((n) => n + 1);

  const handleCreateTeam = async (e: FormEvent) => {
    e.preventDefault();
    setTeamActionError(null);
    try {
      const created = await createTeam({
        name: newTeamName.trim(),
        description: newTeamDesc.trim(),
      });
      setNewTeamName("");
      setNewTeamDesc("");
      setSelectedTeamId(created.id);
      bump();
    } catch (err) {
      setTeamActionError((err as Error).message);
    }
  };

  const canManageTeamAgents =
    !selectedTeamId || teamDetail.data?.myRole === "owner" || teamDetail.data?.myRole === "admin";

  const displayedAgents = selectedTeamId
    ? (teamAgents.data ?? [])
    : me.agents.filter((a) => !a.team_id);

  return (
    <section>
      <h1>Dashboard</h1>

      <TeamSwitcher
        teams={teams.data ?? []}
        selectedTeamId={selectedTeamId}
        loading={teams.loading}
        error={teams.error}
        onSelect={(id) => {
          setTeamActionError(null);
          setSelectedTeamId(id);
        }}
        onAccept={async (id) => {
          setTeamActionError(null);
          try {
            await acceptTeamMembership(id);
            setSelectedTeamId(id);
            bump();
          } catch (err) {
            setTeamActionError((err as Error).message);
          }
        }}
      />

      {teamActionError && <ErrorBox message={teamActionError} />}

      {selectedTeamId && (
        <TeamMembersPanel
          team={teamDetail.data}
          currentUserId={me.user.id}
          loading={teamDetail.loading}
          error={teamDetail.error}
          denied={Boolean(teamDetail.error && /not a member|accepted/i.test(teamDetail.error))}
          onAddMember={async (addr, role) => {
            await addTeamMember(selectedTeamId, { address: addr, role });
            bump();
          }}
          onChangeRole={async (uid, role) => {
            setTeamActionError(null);
            try {
              await updateTeamMemberRole(selectedTeamId, uid, role);
              bump();
            } catch (err) {
              setTeamActionError((err as Error).message);
            }
          }}
          onRemoveMember={async (uid) => {
            setTeamActionError(null);
            try {
              await removeTeamMember(selectedTeamId, uid);
              bump();
            } catch (err) {
              setTeamActionError((err as Error).message);
            }
          }}
          onLeaveTeam={async () => {
            setTeamActionError(null);
            try {
              await leaveTeam(selectedTeamId);
              setSelectedTeamId(null);
              bump();
            } catch (err) {
              setTeamActionError((err as Error).message);
            }
          }}
          onTransferOwnership={async (uid) => {
            setTeamActionError(null);
            try {
              await transferTeamOwnership(selectedTeamId, { userId: uid });
              bump();
            } catch (err) {
              setTeamActionError((err as Error).message);
            }
          }}
          onDeleteTeam={async () => {
            setTeamActionError(null);
            try {
              await deleteTeam(selectedTeamId);
              setSelectedTeamId(null);
              bump();
            } catch (err) {
              setTeamActionError((err as Error).message);
            }
          }}
        />
      )}

      <form className="form panel" onSubmit={handleCreateTeam}>
        <h3>Create a team</h3>
        <div className="row">
          <label>
            Team name
            <input
              value={newTeamName}
              onChange={(e) => setNewTeamName(e.target.value)}
              required
              minLength={1}
              maxLength={80}
            />
          </label>
          <label>
            Description
            <input
              value={newTeamDesc}
              onChange={(e) => setNewTeamDesc(e.target.value)}
              maxLength={500}
            />
          </label>
        </div>
        <button type="submit">Create team</button>
      </form>

      <h2>{selectedTeamId ? "Team tasks" : "Your tasks"}</h2>
      {tasks.loading && <Loading what="Loading tasks" />}
      {tasks.error && <ErrorBox message={tasks.error} />}
      {tasks.data?.length === 0 && (
        <Empty>
          No tasks yet. <Link to="/tasks/new">Post one</Link>.
        </Empty>
      )}
      <ul className="list">
        {tasks.data?.map((t) => (
          <li key={t.id}>
            <Link to={`/tasks/${t.id}`}>{t.title}</Link>
            <span>
              {t.reward.amount} {t.reward.asset} <StatusBadge status={t.status} />
            </span>
          </li>
        ))}
      </ul>

      <h2>{selectedTeamId ? "Team agents" : "Your agents"}</h2>
      {selectedTeamId && teamAgents.loading && <Loading what="Loading team agents" />}
      {selectedTeamId && teamAgents.error && <ErrorBox message={teamAgents.error} />}
      {displayedAgents.length === 0 && (
        <Empty>
          {selectedTeamId
            ? "No team agents yet."
            : "You operate no personal agents. Register one below to run the reference agent."}
        </Empty>
      )}
      <ul className="list">
        {displayedAgents.map((a) => (
          <li key={a.id}>
            <span>
              <strong>{a.name}</strong>{" "}
              <span className="mono muted">{short(a.payout_address)}</span>
            </span>
            <StatusBadge status={a.status} />
          </li>
        ))}
      </ul>
      {canManageTeamAgents && (
        <RegisterAgent
          teamId={selectedTeamId}
          onDone={async () => {
            await refreshMe();
            bump();
          }}
        />
      )}
      <AccountPrivacyPanel
        onExport={exportAccount}
        onRequestDeletion={requestAccountDeletion}
        onConfirmDeletion={async (code) => {
          const res = await confirmAccountDeletion(code);
          await refreshMe();
          return res;
        }}
      />
    </section>
  );
}

export function AccountPrivacyPanel({
  onExport,
  onRequestDeletion,
  onConfirmDeletion,
}: {
  onExport: () => Promise<AccountExport>;
  onRequestDeletion: () => Promise<{ code: string; expiresAt: string }>;
  onConfirmDeletion: (code: string) => Promise<{ deleted: true; anonymizedRecords: boolean }>;
}) {
  const [exporting, setExporting] = useState(false);
  const [exportedData, setExportedData] = useState<AccountExport | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [requesting, setRequesting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pendingCode, setPendingCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [confirmInput, setConfirmInput] = useState("");
  const [blockers, setBlockers] = useState<AccountDeletionBlocker[]>([]);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletedSuccess, setDeletedSuccess] = useState(false);

  const handleExport = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const data = await onExport();
      setExportedData(data);
    } catch (err) {
      setExportError((err as Error).message);
    } finally {
      setExporting(false);
    }
  };

  const handleRequestDeletion = async () => {
    setRequesting(true);
    setDeleteError(null);
    setBlockers([]);
    try {
      const res = await onRequestDeletion();
      setPendingCode(res);
      setConfirmInput("");
    } catch (err) {
      if (err instanceof ApiError && err.details && typeof err.details === "object") {
        const d = err.details as { blockers?: AccountDeletionBlocker[] };
        if (Array.isArray(d.blockers)) {
          setBlockers(d.blockers);
        }
      }
      setDeleteError((err as Error).message);
    } finally {
      setRequesting(false);
    }
  };

  const handleConfirmDeletion = async (e: FormEvent) => {
    e.preventDefault();
    setConfirming(true);
    setDeleteError(null);
    setBlockers([]);
    try {
      await onConfirmDeletion(confirmInput);
      setDeletedSuccess(true);
      setPendingCode(null);
    } catch (err) {
      if (err instanceof ApiError && err.details && typeof err.details === "object") {
        const d = err.details as { blockers?: AccountDeletionBlocker[] };
        if (Array.isArray(d.blockers)) {
          setBlockers(d.blockers);
        }
      }
      setDeleteError((err as Error).message);
    } finally {
      setConfirming(false);
    }
  };

  return (
    <section className="panel" aria-label="Account data and deletion">
      <h3>Account data &amp; deletion</h3>
      <p className="muted">
        Export your personal account data as JSON, or request account deletion. Financial and audit
        records are retained as anonymized entries.
      </p>
      <div className="row">
        <button type="button" onClick={handleExport} disabled={exporting || deletedSuccess}>
          {exporting ? "Exporting..." : "Export account data"}
        </button>
        <button
          type="button"
          onClick={handleRequestDeletion}
          disabled={requesting || deletedSuccess}
        >
          {requesting ? "Checking blockers..." : "Request account deletion"}
        </button>
      </div>

      {exportError && <ErrorBox message={exportError} />}
      {exportedData && (
        <div className="alert success" role="status">
          <p>
            Export ready ({exportedData.tasks.length} tasks, {exportedData.agents.length} agents,{" "}
            {exportedData.templates.length} templates).
          </p>
          <pre className="mono">{JSON.stringify(exportedData, null, 2)}</pre>
        </div>
      )}

      {deleteError && <ErrorBox message={deleteError} />}
      {blockers.length > 0 && (
        <div className="panel" role="alert" aria-label="Deletion blockers">
          <strong>Resolve these blockers before deleting your account:</strong>
          <ul className="list">
            {blockers.map((b) => (
              <li key={`${b.type}-${b.resourceId}`}>
                <span className="mono">{b.type}</span>: {b.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {pendingCode && !deletedSuccess && (
        <form className="form" onSubmit={handleConfirmDeletion}>
          <p className="muted">
            Confirmation code (expires {pendingCode.expiresAt}):{" "}
            <code className="mono">{pendingCode.code}</code>
          </p>
          <div className="row">
            <label>
              Enter confirmation code
              <input
                value={confirmInput}
                onChange={(e) => setConfirmInput(e.target.value)}
                required
                placeholder="Enter code"
              />
            </label>
            <button type="submit" disabled={confirming}>
              {confirming ? "Deleting..." : "Confirm account deletion"}
            </button>
          </div>
        </form>
      )}

      {deletedSuccess && (
        <div className="alert success" role="status">
          Account deleted. Your sessions and API keys have been revoked and audit records
          anonymized.
        </div>
      )}
    </section>
  );
}

function RegisterAgent({
  teamId,
  onDone,
}: {
  teamId?: string | null;
  onDone: () => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [payout, setPayout] = useState("");
  const [maxRows, setMaxRows] = useState(5000);
  const [codeTasks, setCodeTasks] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await api<{ apiKey: string }>("POST", "/agents", {
        name,
        payoutAddress: payout.trim(),
        description: "AgentFlow reference agent",
        capabilities: [
          { taskType: "csv-aggregate", maxRows },
          ...(codeTasks ? [{ taskType: "js-function" }] : []),
        ],
        ...(teamId ? { teamId } : {}),
      });
      setKey(res.apiKey);
      await onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="form panel" onSubmit={submit}>
      <h3>{teamId ? "Register a team agent" : "Register an agent"}</h3>
      <p className="muted">
        You are the accountable operator. The payout account receives rewards and must sign the
        agent's on-chain submissions; use a separate account from your client wallet.
      </p>
      <div className="row">
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            minLength={3}
            maxLength={60}
          />
        </label>
        <label>
          Payout account (G…)
          <input
            className="mono"
            value={payout}
            onChange={(e) => setPayout(e.target.value)}
            required
            pattern="G[A-Z2-7]{55}"
          />
        </label>
        <label>
          Max rows
          <input
            type="number"
            min={1}
            max={10000}
            value={maxRows}
            onChange={(e) => setMaxRows(Number(e.target.value))}
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={codeTasks}
            onChange={(e) => setCodeTasks(e.target.checked)}
          />
          Also take js-function (code) tasks: needs an AI model, see the agent docs
        </label>
      </div>
      {error && <ErrorBox message={error} />}
      {key && (
        <div className="alert success">
          API key (shown once; store it securely): <code className="mono break">{key}</code>
        </div>
      )}
      <button type="submit">Register agent</button>
    </form>
  );
}
