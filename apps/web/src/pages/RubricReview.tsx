import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useParams } from "react-router";
import {
  ApiError,
  assignRubricReviewer,
  getTaskRubric,
  type RubricReviewSummary,
  submitRubricScores,
} from "../api.ts";
import { ErrorBox } from "../components/ui.tsx";

export function RubricReview() {
  const { id = "" } = useParams();
  const [summary, setSummary] = useState<RubricReviewSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewerAddress, setReviewerAddress] = useState("");
  const [scores, setScores] = useState<Record<string, number>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const data = await getTaskRubric(id);
      setSummary(data);
      setScores((prev) => {
        const next = { ...prev };
        for (const c of data.criteria) {
          if (next[c.id] === undefined) next[c.id] = 3;
        }
        return next;
      });
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load rubric");
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleAssign(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStatusMessage(null);
    try {
      await assignRubricReviewer(id, reviewerAddress.trim());
      setReviewerAddress("");
      setStatusMessage("Reviewer assigned.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to assign reviewer");
    }
  }

  async function handleScoreSubmit(e: FormEvent) {
    e.preventDefault();
    if (!summary) return;
    setError(null);
    setStatusMessage(null);
    try {
      const res = await submitRubricScores(
        id,
        summary.criteria.map((c) => ({
          criterionId: c.id,
          score: scores[c.id] ?? 0,
          comment: comments[c.id] ?? "",
        })),
      );
      setStatusMessage(
        res.reviewComplete
          ? `Review complete. Mean score: ${res.meanScore}`
          : "Scores submitted. Waiting for remaining reviewers.",
      );
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to submit scores");
    }
  }

  return (
    <div className="stack">
      <h1>Rubric Review</h1>
      {error && <ErrorBox message={error} />}
      {statusMessage && (
        <div className="alert" role="status">
          {statusMessage}
        </div>
      )}

      {summary && (
        <>
          <section className="card">
            <h2>Summary</h2>
            <p>
              Status: <strong>{summary.isComplete ? "Review complete" : "Pending reviews"}</strong>
            </p>
            <p>
              Overall mean score:{" "}
              <strong>
                {summary.isComplete && summary.overallMeanScore !== null
                  ? `${summary.overallMeanScore} / 5`
                  : "Hidden until review complete"}
              </strong>
            </p>
          </section>

          <form className="card stack" onSubmit={handleAssign}>
            <h2>Assign reviewer</h2>
            <label htmlFor="reviewer-address">Reviewer Stellar address</label>
            <input
              id="reviewer-address"
              value={reviewerAddress}
              onChange={(e) => setReviewerAddress(e.target.value)}
              placeholder="G..."
              required
            />
            <button type="submit">Assign reviewer</button>
          </form>

          <form className="card stack" onSubmit={handleScoreSubmit}>
            <h2>Submit criterion scores (0–5)</h2>
            {summary.criteria.map((criterion) => (
              <div key={criterion.id} className="stack">
                <label htmlFor={`score-${criterion.id}`}>
                  {criterion.title} (max {criterion.maxScore})
                </label>
                {criterion.description && <p className="muted">{criterion.description}</p>}
                <input
                  id={`score-${criterion.id}`}
                  type="number"
                  min={0}
                  max={criterion.maxScore}
                  value={scores[criterion.id] ?? 0}
                  onChange={(e) =>
                    setScores((prev) => ({ ...prev, [criterion.id]: Number(e.target.value) }))
                  }
                />
                <input
                  aria-label={`Comment for ${criterion.title}`}
                  placeholder="Optional comment"
                  value={comments[criterion.id] ?? ""}
                  onChange={(e) =>
                    setComments((prev) => ({ ...prev, [criterion.id]: e.target.value }))
                  }
                />
              </div>
            ))}
            <button type="submit">Submit rubric scores</button>
          </form>
        </>
      )}
    </div>
  );
}
