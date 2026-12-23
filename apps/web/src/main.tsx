import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { Layout } from "./components/Layout.tsx";
import { AgentProfile } from "./pages/AgentProfile.tsx";
import { Agents } from "./pages/Agents.tsx";
import { Arbiter } from "./pages/Arbiter.tsx";
import { CreateTask } from "./pages/CreateTask.tsx";
import { Dashboard } from "./pages/Dashboard.tsx";
import { FeeSponsorships } from "./pages/FeeSponsorships.tsx";
import { Marketplace } from "./pages/Marketplace.tsx";
import { RubricReview } from "./pages/RubricReview.tsx";
import { TaskDetail } from "./pages/TaskDetail.tsx";
import { registerServiceWorker } from "./pwa.ts";
import { SessionProvider } from "./session.tsx";
import "./styles.css";

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: "/", element: <Marketplace /> },
      { path: "/tasks/new", element: <CreateTask /> },
      { path: "/tasks/:id", element: <TaskDetail /> },
      { path: "/tasks/:id/rubric", element: <RubricReview /> },
      { path: "/dashboard", element: <Dashboard /> },
      { path: "/sponsors", element: <FeeSponsorships /> },
      { path: "/agents", element: <Agents /> },
      { path: "/agents/:id", element: <AgentProfile /> },
      { path: "/arbiter", element: <Arbiter /> },
    ],
  },
]);

registerServiceWorker();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <SessionProvider>
      <RouterProvider router={router} />
    </SessionProvider>
  </StrictMode>,
);
