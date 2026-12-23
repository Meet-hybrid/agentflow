import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
  ApiError,
  createFeeSponsor,
  type FeeLedgerEntry,
  type FeeSponsor,
  listFeeSponsors,
  listSponsorLedger,
} from "../api.ts";
import { ErrorBox } from "../components/ui.tsx";

export function FeeSponsorships() {
  const [sponsors, setSponsors] = useState<FeeSponsor[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [ledger, setLedger] = useState<FeeLedgerEntry[]>([]);
  const [sponsorAddress, setSponsorAddress] = useState("");
  const [label, setLabel] = useState("");
  const [budgetStroops, setBudgetStroops] = useState("10000000");
  const [maxFeePerTxStroops, setMaxFeePerTxStroops] = useState("1000000");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await listFeeSponsors();
      setSponsors(res.sponsors);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load fee sponsors");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await createFeeSponsor({
        sponsorAddress: sponsorAddress.trim(),
        label: label.trim(),
        budgetStroops: budgetStroops.trim(),
        maxFeePerTxStroops: maxFeePerTxStroops.trim(),
      });
      setSponsorAddress("");
      setLabel("");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to register fee sponsor");
    }
  }

  async function handleSelect(id: string) {
    setSelectedId(id);
    try {
      const res = await listSponsorLedger(id);
      setLedger(res.entries);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load sponsor ledger");
    }
  }

  return (
    <div className="stack">
      <h1>Fee Sponsorships</h1>
      {error && <ErrorBox message={error} />}

      <form className="card stack" onSubmit={handleCreate}>
        <h2>Register fee sponsor</h2>
        <label htmlFor="sponsor-address">Sponsor Stellar address</label>
        <input
          id="sponsor-address"
          value={sponsorAddress}
          onChange={(e) => setSponsorAddress(e.target.value)}
          placeholder="G..."
          required
        />
        <label htmlFor="sponsor-label">Label</label>
        <input
          id="sponsor-label"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Agent gas budget"
        />
        <label htmlFor="sponsor-budget">Budget (stroops)</label>
        <input
          id="sponsor-budget"
          value={budgetStroops}
          onChange={(e) => setBudgetStroops(e.target.value)}
          required
        />
        <label htmlFor="sponsor-max-fee">Max fee per tx (stroops)</label>
        <input
          id="sponsor-max-fee"
          value={maxFeePerTxStroops}
          onChange={(e) => setMaxFeePerTxStroops(e.target.value)}
          required
        />
        <button type="submit">Register sponsor</button>
      </form>

      <section className="card stack">
        <h2>Registered sponsors</h2>
        {sponsors.length === 0 ? (
          <p className="muted">No fee sponsors registered yet.</p>
        ) : (
          <ul className="stack">
            {sponsors.map((s) => (
              <li key={s.id}>
                <strong>{s.label || s.sponsorAddress}</strong> — Remaining {s.remainingStroops} /{" "}
                {s.budgetStroops} stroops{" "}
                <button type="button" onClick={() => void handleSelect(s.id)}>
                  View ledger
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {selectedId && (
        <section className="card stack">
          <h2>Sponsorship accounting ledger</h2>
          {ledger.length === 0 ? (
            <p className="muted">No sponsored transactions recorded yet.</p>
          ) : (
            <ul>
              {ledger.map((entry) => (
                <li key={entry.id}>
                  {entry.beneficiaryAddress} — {entry.feeStroops} stroops ({entry.txHash})
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
