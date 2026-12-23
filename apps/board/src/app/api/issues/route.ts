// Reads the issue queue from GitHub on the server, so visitors share one cached
// copy instead of each browser spending its own 60-requests-an-hour GitHub
// allowance. Set GITHUB_TOKEN (read-only, public repos) to raise the server's
// limit; without it the cache alone keeps usage to a few calls an hour.

import { githubApiBase } from "../../github-api";
import { REPO } from "../../repo";

const GITHUB = githubApiBase();
const MAX_OPEN_PAGES = 10;
const CACHE_SECONDS = 300;

type Issue = {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  updated_at: string;
  assignees: Array<{ login: string }>;
  labels: Array<{ name: string; description?: string }>;
};

type RawIssue = Issue & { pull_request?: unknown };

function headers(): HeadersInit {
  const token = process.env.GITHUB_TOKEN?.trim();
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: headers(), next: { revalidate: CACHE_SECONDS } });
  if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
  return (await response.json()) as T;
}

// The issues endpoint also returns pull requests; those are dropped. Only the
// fields the board uses are kept.
async function fetchIssues(state: "open" | "closed", pages: number): Promise<Issue[]> {
  const all: Issue[] = [];
  for (let page = 1; page <= pages; page++) {
    const batch = await getJson<RawIssue[]>(
      `${GITHUB}/repos/${REPO}/issues?state=${state}&sort=updated&per_page=100&page=${page}`,
    );
    for (const issue of batch) {
      if (issue.pull_request) continue;
      all.push({
        number: issue.number,
        title: issue.title,
        html_url: issue.html_url,
        state: issue.state,
        updated_at: issue.updated_at,
        assignees: issue.assignees.map(({ login }) => ({ login })),
        labels: issue.labels.map(({ name, description }) => ({ name, description })),
      });
    }
    if (batch.length < 100) break;
  }
  return all;
}

// Exact total from the search API, which counts issues only.
async function countClosed(): Promise<number | null> {
  try {
    const q = encodeURIComponent(`repo:${REPO} is:issue is:closed`);
    const result = await getJson<{ total_count: number }>(
      `${GITHUB}/search/issues?q=${q}&per_page=1`,
    );
    return result.total_count;
  } catch {
    return null;
  }
}

export async function GET() {
  try {
    const [open, closed, closedTotal] = await Promise.all([
      fetchIssues("open", MAX_OPEN_PAGES),
      fetchIssues("closed", 1),
      countClosed(),
    ]);
    return Response.json(
      { issues: [...open, ...closed], closedTotal, fetchedAt: new Date().toISOString() },
      {
        headers: {
          "Cache-Control": `public, s-maxage=${CACHE_SECONDS}, stale-while-revalidate=600`,
        },
      },
    );
  } catch (cause) {
    return Response.json(
      { error: cause instanceof Error ? cause.message : "GitHub request failed" },
      { status: 502 },
    );
  }
}
