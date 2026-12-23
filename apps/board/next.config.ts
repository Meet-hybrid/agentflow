import path from "node:path";
import type { NextConfig } from "next";

const testMode = process.env.NODE_ENV !== "production" && process.env.BOARD_TEST_MODE === "1";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  distDir: testMode ? process.env.BOARD_TEST_DIST_DIR : ".next",
  agentRules: testMode ? false : undefined,
  experimental: testMode ? { agentUpgrade: false } : undefined,
  typescript: testMode ? { tsconfigPath: process.env.BOARD_TEST_TSCONFIG_PATH } : undefined,
  turbopack: { root: path.resolve(import.meta.dirname, "../..") },
};

export default nextConfig;
