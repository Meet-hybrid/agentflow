import type { Metadata } from "next";
import Link from "next/link";
import { REPO_URL } from "./repo";
import "./globals.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "AgentFlow issues",
  description: "Open AgentFlow issues, Stellar Wave labels, assignments and the Wave budget.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <div className="site-container site-header-inner">
            <Link href="/issues" className="site-wordmark">
              AgentFlow
            </Link>
            <nav className="site-nav" aria-label="Main">
              <Link href="/issues">Issues</Link>
              <Link href="/admin">Admin</Link>
              <a href={REPO_URL}>GitHub</a>
            </nav>
          </div>
        </header>
        {children}
        <footer className="site-footer">
          <div className="site-container site-footer-inner">
            <p>Read from GitHub. Assignments made here are GitHub assignments.</p>
            <nav aria-label="Project">
              <a href={`${REPO_URL}/blob/main/CONTRIBUTING.md`}>Contributing</a>
              <a href={`${REPO_URL}/blob/main/SECURITY.md`}>Security</a>
            </nav>
          </div>
        </footer>
      </body>
    </html>
  );
}
