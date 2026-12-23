export function githubApiBase(): string {
  if (process.env.NODE_ENV !== "production" && process.env.BOARD_TEST_MODE === "1") {
    const url = process.env.BOARD_TEST_GITHUB_URL?.trim();
    if (!url) throw new Error("The board test GitHub URL is not configured.");
    return url.replace(/\/$/, "");
  }
  return "https://api.github.com";
}
