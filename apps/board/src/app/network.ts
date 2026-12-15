import deployment from "../../../../deployments/testnet.json";

export const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
export const RPC_URL = "https://soroban-testnet.stellar.org";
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
