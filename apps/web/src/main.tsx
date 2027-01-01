import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { registerServiceWorker } from "./pwa.ts";
import { routes } from "./routes.tsx";
import { SessionProvider } from "./session.tsx";
import "./styles.css";

const router = createBrowserRouter(routes);

registerServiceWorker();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <SessionProvider>
      <RouterProvider router={router} />
    </SessionProvider>
  </StrictMode>,
);
