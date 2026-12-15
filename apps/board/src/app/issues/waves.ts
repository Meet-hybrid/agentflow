// Stellar Wave settings for the issue board's budget panel.
//
// Dates are copied from https://www.drips.network/wave/stellar, read as UTC.
// When Drips announces a Wave, set its start and end here. An issue counts
// toward a Wave when it was assigned during that Wave's dates; its points
// come from its complexity label.

export const WAVE_BUDGET_POINTS = 25_000;

export const COMPLEXITY_POINTS: Record<string, number> = {
  "complexity: trivial": 100,
  "complexity: medium": 150,
  "complexity: high": 200,
};

export type Wave = { number: number; start: string | null; end: string | null };

export const WAVES: Wave[] = [
  { number: 12, start: "2026-12-16T14:00:00Z", end: "2026-12-23T14:00:00Z" },
];
