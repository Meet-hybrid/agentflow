import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AccountPrivacyPanel } from "../src/pages/Dashboard.tsx";

it("renders account export and deletion controls", () => {
  const html = renderToStaticMarkup(
    <AccountPrivacyPanel
      onExport={vi.fn()}
      onRequestDeletion={vi.fn()}
      onConfirmDeletion={vi.fn()}
    />,
  );
  expect(html).toContain("Account data &amp; deletion");
  expect(html).toContain("Export account data");
  expect(html).toContain("Request account deletion");
});
