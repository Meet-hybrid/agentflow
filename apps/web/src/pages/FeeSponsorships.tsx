import { type FormEvent, useState } from "react";
import { api } from "../api.ts";
import { useAsync } from "../components/ui.tsx";

interface Grant {
  sponsor: string;
  beneficiary: string;
  budget: string;
  spent: string;
  reserved: string;
}

export function FeeSponsorships() {
  const [beneficiary, setBeneficiary] = useState("");
  const [budget, setBudget] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const grants = useAsync(() => api<Grant[]>("GET", "/fee-sponsorships"), []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await api("PUT", "/fee-sponsorships", {
        beneficiary: beneficiary.trim(),
        budget: Number(budget),
      });
      await grants.reload();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the fee budget.");
    } finally {
      setPending(false);
    }
  }

  return (
    <details className="panel">
      <summary>Fee sponsorships</summary>
      <p className="muted">The configured sponsor can set a budget per signing address.</p>
      <form onSubmit={save} className="row">
        <label className="field">
          Beneficiary address
          <input required value={beneficiary} onChange={(e) => setBeneficiary(e.target.value)} />
        </label>
        <label className="field">
          Budget (stroops)
          <input
            required
            type="number"
            min={1}
            max={1_000_000_000_000}
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
          />
        </label>
        <button type="submit" disabled={pending}>
          Save fee budget
        </button>
      </form>
      {(error || grants.error) && <p role="alert">{error || grants.error}</p>}
      <ul className="list">
        {grants.data?.map((grant) => (
          <li key={grant.sponsor + grant.beneficiary}>
            <span className="mono prewrap">
              {grant.sponsor} sponsors {grant.beneficiary}
            </span>
            <span>
              {grant.spent} spent · {grant.reserved} reserved · {grant.budget} total stroops
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
