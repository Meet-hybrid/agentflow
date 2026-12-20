import type { TaskNotification } from "@agentflow/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { NotificationBell, NotificationPanel } from "../src/components/Layout.tsx";

const panel = (items: TaskNotification[] | null, error = false) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <NotificationPanel
        items={items}
        error={error}
        retry={vi.fn()}
        mark={vi.fn()}
        close={vi.fn()}
      />
    </MemoryRouter>,
  );
it("starts collapsed and renders loading, empty and retry states", () => {
  const bell = renderToStaticMarkup(<NotificationBell />);
  expect(bell).toContain('aria-expanded="false"');
  expect(bell).toContain("0 unread notifications");
  expect(panel(null)).toContain("Loading notifications");
  expect(panel([])).toContain("No notifications");
  expect(panel([], true)).toContain('role="alert"');
  expect(panel([], true)).toContain("Retry");
});
it("offers keyboard-accessible task links and read actions only for unread items", () => {
  const item: TaskNotification = {
    id: "1",
    taskId: "task-1",
    type: "assignment",
    title: "Task assigned",
    body: "Sales",
    createdAt: "2026-01-01",
    readAt: null,
  };
  const content = panel([item]);
  expect(content).toContain('href="/tasks/task-1"');
  expect(content).toContain("Sales");
  expect(content).toContain("Mark all read");
  expect(content).toContain("Mark read");
  expect(panel([{ ...item, readAt: item.createdAt }])).not.toContain("Mark read");
});
