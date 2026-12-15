import type { Metadata } from "next";
import Dashboard from "./dashboard";
import LoginForm from "./login-form";
import { adminConfig, isSignedIn } from "./server";

export const metadata: Metadata = {
  title: "Admin · AgentFlow issues",
  robots: { index: false, follow: false },
};

export default async function AdminPage() {
  if (!adminConfig()) {
    return (
      <main className="site-container app-page">
        <h1 className="page-title">Admin</h1>
        <p className="page-sub">
          The admin area is not set up on this server. See apps/board/README.md.
        </p>
      </main>
    );
  }
  return (await isSignedIn()) ? <Dashboard /> : <LoginForm />;
}
