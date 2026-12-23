import { useEffect, useState } from "react";

/** Pure decision helpers, unit-tested in test/pwa.test.ts (#172). */
export function shouldRegisterServiceWorker(env: {
  isProd: boolean;
  hasServiceWorker: boolean;
  protocol: string;
}): boolean {
  return env.isProd && env.hasServiceWorker && env.protocol !== "file:";
}

export function isStandaloneDisplay(matchMedia: (q: string) => { matches: boolean }): boolean {
  return matchMedia("(display-mode: standalone)").matches;
}

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export function registerServiceWorker(): void {
  if (
    !shouldRegisterServiceWorker({
      isProd: import.meta.env.PROD,
      hasServiceWorker: "serviceWorker" in navigator,
      protocol: window.location.protocol,
    })
  ) {
    return;
  }
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Offline shell is progressive enhancement; the app works without it.
    });
  });
}

/** Tracks connectivity; on reconnect the app refetches (data refreshes online). */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      window.dispatchEvent(new Event("agentflow:online"));
    };
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);
  return online;
}

/** Captures beforeinstallprompt so the UI can offer installation. */
export function useInstallPrompt(): { canInstall: boolean; install: () => Promise<void> } {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  useEffect(() => {
    if (isStandaloneDisplay(window.matchMedia.bind(window))) return;
    const handler = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
    };
    const installed = () => setDeferred(null);
    window.addEventListener("beforeinstallprompt", handler);
    window.addEventListener("appinstalled", installed);
    return () => {
      window.removeEventListener("beforeinstallprompt", handler);
      window.removeEventListener("appinstalled", installed);
    };
  }, []);
  return {
    canInstall: deferred !== null,
    install: async () => {
      if (!deferred) return;
      await deferred.prompt();
      await deferred.userChoice;
      setDeferred(null);
    },
  };
}
