import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { AgentProfile } from "../src/pages/AgentProfile.tsx";
import { Marketplace } from "../src/pages/Marketplace.tsx";
import { TaskDetail } from "../src/pages/TaskDetail.tsx";
import { SessionProvider } from "../src/session.tsx";

describe("page-level loading states", () => {
  it("renders the marketplace page loading state", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/marketplace"]}>
        <SessionProvider>
          <Routes>
            <Route path="/marketplace" element={<Marketplace />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );
    expect(html).toContain("Loading tasks");
  });

  it("renders the agent profile page loading state", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/agents/agent-1"]}>
        <SessionProvider>
          <Routes>
            <Route path="/agents/:id" element={<AgentProfile />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );
    expect(html).toContain("Loading agent profile");
  });

  it("renders the task detail page loading state", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/tasks/task-1"]}>
        <SessionProvider>
          <Routes>
            <Route path="/tasks/:id" element={<TaskDetail />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );
    expect(html).toContain("Loading task");
  });
});
