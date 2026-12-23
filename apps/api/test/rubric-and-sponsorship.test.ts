import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { getRubricSummary, submitRubricReview } from "../src/services/rubric.ts";
import { registerSponsor, sponsorTransaction } from "../src/services/sponsorship.ts";

describe("rubric & sponsorship services (#225, #232)", () => {
  it("hides rubric scores until required reviews complete and computes mean", async () => {
    const taskId = "11111111-1111-4111-8111-111111111111";
    const criteria = [
      { id: "c1", task_id: taskId, title: "Clarity", description: "", position: 0 },
      { id: "c2", task_id: taskId, title: "Accuracy", description: "", position: 1 },
    ];
    const reviews: Array<{
      id: string;
      task_id: string;
      reviewer_address: string;
      mean_score: string;
      completed_at: Date;
    }> = [];
    const scores: Array<{
      id: string;
      task_id: string;
      reviewer_address: string;
      criterion_id: string;
      score: number;
      comment: string | null;
    }> = [];

    const mockDb = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("FROM tasks")) {
          return {
            rows: [
              {
                id: taskId,
                task_type: "rubric-reviewed",
                status: "under_review",
                client_address: "GCLIENT",
                assigned_agent_address: "GAGENT",
                spec: { minReviewers: 1 },
              },
            ],
          };
        }
        if (sql.includes("FROM rubric_criteria")) return { rows: criteria };
        if (sql.includes("FROM rubric_reviews") && sql.includes("reviewer_address = $2")) {
          return { rows: reviews.filter((r) => r.reviewer_address === params[1]) };
        }
        if (sql.includes("FROM rubric_reviews")) return { rows: reviews };
        if (sql.includes("FROM rubric_scores")) return { rows: scores };
        if (sql.includes("INSERT INTO rubric_reviews")) {
          reviews.push({
            id: params[0] as string,
            task_id: params[1] as string,
            reviewer_address: params[2] as string,
            mean_score: params[3] as string,
            completed_at: new Date(),
          });
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO rubric_scores")) {
          scores.push({
            id: params[0] as string,
            task_id: params[1] as string,
            reviewer_address: params[2] as string,
            criterion_id: params[3] as string,
            score: params[4] as number,
            comment: (params[5] as string | null) ?? null,
          });
          return { rows: [] };
        }
        return { rows: [] };
      },
      async connect() {
        return {
          query: (sql: string, params?: unknown[]) => mockDb.query(sql, params),
          release() {},
        };
      },
    } as unknown as Parameters<typeof getRubricSummary>[0];

    const before = await getRubricSummary(mockDb, taskId);
    expect(before.scoresHidden).toBe(true);
    expect(before.aggregateMean).toBeNull();

    const submitted = await submitRubricReview(mockDb, taskId, "GREVIEWER", {
      scores: [
        { criterionId: "c1", score: 4 },
        { criterionId: "c2", score: 5 },
      ],
    });
    expect(submitted.meanScore).toBe(4.5);
    expect(submitted.reviewComplete).toBe(true);

    const after = await getRubricSummary(mockDb, taskId);
    expect(after.scoresHidden).toBe(false);
    expect(after.aggregateMean).toBe(4.5);
  });

  it("tracks sponsor budget and rejects when budget is exhausted", async () => {
    const sponsorKp = Keypair.random();
    const sponsorRow = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Core Sponsor",
      sponsor_address: sponsorKp.publicKey(),
      owner_address: sponsorKp.publicKey(),
      budget_stroops: "500",
      spent_stroops: "0",
      active: true,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const mockDb = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("INSERT INTO fee_sponsors")) {
          return { rows: [sponsorRow] };
        }
        if (sql.includes("SELECT * FROM fee_sponsors")) {
          return { rows: [sponsorRow] };
        }
        if (sql.includes("UPDATE fee_sponsors")) {
          sponsorRow.spent_stroops = String(
            BigInt(sponsorRow.spent_stroops) + BigInt(params[1] as string),
          );
          return { rows: [sponsorRow] };
        }
        return { rows: [] };
      },
      async connect() {
        return {
          query: (sql: string, params?: unknown[]) => mockDb.query(sql, params),
          release() {},
        };
      },
    } as unknown as Parameters<typeof registerSponsor>[0];

    const created = await registerSponsor(mockDb, sponsorKp.publicKey(), {
      name: "Core Sponsor",
      sponsorAddress: sponsorKp.publicKey(),
      budgetStroops: 500n,
    });
    expect(created.remainingStroops).toBe("500");

    const ok = await sponsorTransaction(mockDb, created.id, "GAGENT", { feeStroops: 300n });
    expect(ok.sponsor.remainingStroops).toBe("200");

    await expect(
      sponsorTransaction(mockDb, created.id, "GAGENT", { feeStroops: 300n }),
    ).rejects.toThrow(/budget exhausted/i);
  });
});
