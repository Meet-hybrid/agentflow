import { describe, expect, it } from "vitest";
import manifestRaw from "../public/manifest.webmanifest?raw";
import swRaw from "../public/sw.js?raw";
import { isStandaloneDisplay, shouldRegisterServiceWorker } from "../src/pwa.ts";

describe("pwa registration (#172)", () => {
  it("registers only in production over http(s) with SW support", () => {
    expect(
      shouldRegisterServiceWorker({ isProd: true, hasServiceWorker: true, protocol: "https:" }),
    ).toBe(true);
    expect(
      shouldRegisterServiceWorker({ isProd: false, hasServiceWorker: true, protocol: "https:" }),
    ).toBe(false);
    expect(
      shouldRegisterServiceWorker({ isProd: true, hasServiceWorker: false, protocol: "https:" }),
    ).toBe(false);
    expect(
      shouldRegisterServiceWorker({ isProd: true, hasServiceWorker: true, protocol: "file:" }),
    ).toBe(false);
  });
  it("detects standalone display mode", () => {
    expect(isStandaloneDisplay(() => ({ matches: true }))).toBe(true);
    expect(isStandaloneDisplay(() => ({ matches: false }))).toBe(false);
  });
});

describe("pwa manifest and service worker (#172)", () => {
  const manifest = JSON.parse(manifestRaw);
  it("is installable: name, standalone, start_url, icons", () => {
    expect(manifest.name).toBe("AgentFlow");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
  });
  it("service worker precaches shell, never caches API, falls back offline", () => {
    const sw = swRaw;
    expect(sw).toContain("/offline.html");
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain('caches.match("/index.html")');
  });
});
