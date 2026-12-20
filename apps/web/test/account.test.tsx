import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { AccountDataPanel } from "../src/pages/Dashboard.tsx";

function renderPanel(initialState?: Parameters<typeof AccountDataPanel>[0]["initialState"]) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <AccountDataPanel onDeleted={vi.fn(async () => {})} initialState={initialState} />
    </MemoryRouter>,
  );
}

describe("AccountDataPanel", () => {
  it("renders export and deletion actions", () => {
    const html = renderPanel();
    expect(html).toContain("Export account data");
    expect(html).toContain("Request account deletion");
  });

  it("renders loading states for export, blocker check, and confirmation", () => {
    expect(renderPanel({ exporting: true })).toContain("Exporting...");
    expect(renderPanel({ requesting: true })).toContain("Checking blockers...");
    expect(
      renderPanel({
        confirming: true,
        pendingCode: { code: "ABCD1234", expiresAt: "2026-12-20T20:00:00Z" },
      }),
    ).toContain("Deleting account...");
  });

  it("renders error, blocker, code-confirmation, and success states", () => {
    const blocked = renderPanel({
      deleteError: "resolve all account blockers before requesting deletion",
      blockers: [{ type: "active_agent", id: "a1", reason: 'Agent "bot" is still active' }],
    });
    expect(blocked).toContain('role="alert"');
    expect(blocked).toContain("Resolve these blockers before deleting your account:");
    expect(blocked).toContain("Agent &quot;bot&quot; is still active");

    const confirm = renderPanel({
      pendingCode: { code: "ABCD1234", expiresAt: "2026-12-20T20:00:00Z" },
    });
    expect(confirm).toContain("ABCD1234");
    expect(confirm).toContain("Confirm account deletion");

    const success = renderPanel({
      exportSuccess: "Account data exported.",
      deleteSuccess: "Your account has been deleted and personal records anonymized.",
    });
    expect(success).toContain("Account data exported.");
    expect(success).toContain("Your account has been deleted and personal records anonymized.");
  });
});
