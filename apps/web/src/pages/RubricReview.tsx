import { type FormEvent, useEffect, useState } from "react";
import { api } from "../api.ts";

interface RubricView {
  criteria: string[];
  complete: boolean;
  canScore: boolean;
  output?: { text: string };
  revision?: number;
  mean?: number;
}

export function RubricReview({ taskId }: { taskId: string }) {
  const url = `/tasks/${taskId}/rubric`;
  const [rubric, setRubric] = useState<RubricView>();
  const [scores, setScores] = useState<Record<number, number>>({});
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let ignore = false;
    const refresh = () =>
      api<RubricView>("GET", url)
        .then((value) => {
          if (!ignore) setRubric(value);
        })
        .catch((err: unknown) => {
          if (!ignore) setError(err instanceof Error ? err.message : "Could not load the rubric.");
        });
    void refresh();
    const timer = setInterval(refresh, 5_000);
    return () => {
      ignore = true;
      clearInterval(timer);
    };
  }, [url]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rubric?.canScore || pending) return;
    setPending(true);
    setError("");
    try {
      await api("POST", `${url}/scores`, {
        revision: rubric.revision,
        scores: rubric.criteria.map((_, index) => scores[index]),
      });
      setScores({});
      setRubric(await api<RubricView>("GET", url));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not submit scores.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="panel">
      <h3>Rubric review</h3>
      {error && <p role="alert">{error}</p>}
      {!rubric && !error && <p role="status">Loading rubric…</p>}
      {rubric && (
        <>
          <ol>
            {rubric.criteria.map((criterion) => (
              <li key={criterion}>{criterion}</li>
            ))}
          </ol>
          {rubric.complete ? (
            <p>Mean score: {rubric.mean?.toFixed(2)} / 5</p>
          ) : (
            <p>Scores appear after every assigned review is complete.</p>
          )}
          {rubric.canScore && (
            <form key={rubric.revision} onSubmit={submit}>
              <p className="prewrap">{rubric.output?.text}</p>
              {rubric.criteria.map((criterion, index) => (
                <label key={criterion} className="field">
                  Score for {criterion}
                  <select
                    required
                    value={scores[index] ?? ""}
                    onChange={(event) => {
                      const value = event.target.value;
                      setScores((previous) => {
                        const next = { ...previous };
                        if (value === "") delete next[index];
                        else next[index] = Number(value);
                        return next;
                      });
                    }}
                  >
                    <option value="">Choose a score</option>
                    {[0, 1, 2, 3, 4, 5].map((score) => (
                      <option key={score}>{score}</option>
                    ))}
                  </select>
                </label>
              ))}
              <button type="submit" disabled={pending}>
                Submit rubric scores
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}
