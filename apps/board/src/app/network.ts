import deployment from "../../../../deployments/testnet.json";

export const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
const testMode =
  process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_BOARD_TEST_MODE === "1";
const testRpcUrl = testMode ? process.env.NEXT_PUBLIC_BOARD_TEST_RPC_URL : undefined;
if (testMode && !testRpcUrl) throw new Error("The board test RPC URL is not configured.");
export const RPC_URL = testRpcUrl ?? "https://soroban-testnet.stellar.org";
export const EXPLORER = "https://stellar.expert/explorer/testnet";

export const ESCROW = deployment.contractId;
export const WASM_SHA256 = deployment.wasmSha256;
export const ARBITER = deployment.arbiter;
export const ADMIN = deployment.admin;
export const REVIEW_WINDOW_SECONDS = deployment.reviewWindowSeconds;
export const DEPLOYED_AT = deployment.deployedAt;

const xlm = deployment.assets.find((asset) => asset.code === "XLM");
if (!xlm) throw new Error("deployments/testnet.json lists no XLM asset");
export const XLM = xlm.contractId;

export const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
