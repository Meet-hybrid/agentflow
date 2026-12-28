import { setWalletAdapter, type WalletAdapter } from "../src/wallet.ts";

export interface FakeApiReply {
  status?: number;
  body?: unknown;
}

export interface ApiCall {
  method: string;
  url: string;
  body?: unknown;
  headers?: HeadersInit;
}

export class FakeApi {
  readonly calls: ApiCall[] = [];
  private replies = new Map<string, FakeApiReply[]>();
  private originalFetch = globalThis.fetch;

  reply(method: string, path: string, reply: FakeApiReply) {
    const key = `${method.toUpperCase()} ${path}`;
    const replies = this.replies.get(key) ?? [];
    replies.push(reply);
    this.replies.set(key, replies);
  }

  install() {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ??
        (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET")
      ).toUpperCase();
      const path = new URL(url).pathname + new URL(url).search;
      let body: unknown;
      if (init?.body) body = JSON.parse(String(init.body));
      this.calls.push({ method, url, body, headers: init?.headers });
      const replies = this.replies.get(`${method} ${path}`);
      const reply = replies?.shift();
      if (!reply) {
        return new Response(
          JSON.stringify({
            error: { code: "NOT_FOUND", message: `No fake reply for ${method} ${path}` },
          }),
          { status: 404 },
        );
      }
      const status = reply.status ?? 200;
      return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
  }

  restore() {
    globalThis.fetch = this.originalFetch;
  }
}

export class FakeWallet implements WalletAdapter {
  address = "GFAKE";
  network = "Testnet";
  networkPassphrase = "Test SDF Network ; September 2015";
  signedTxXdr = "signed-xdr";
  signerAddress?: string;
  signError?: { message: string };
  readonly signCalls: Array<{ xdr: string; networkPassphrase: string; address: string }> = [];

  async isConnected() {
    return { isConnected: true };
  }

  async requestAccess() {
    return { address: this.address };
  }

  async getNetwork() {
    return { network: this.network, networkPassphrase: this.networkPassphrase };
  }

  async signTransaction(xdr: string, options: { networkPassphrase: string; address: string }) {
    this.signCalls.push({ xdr, ...options });
    if (this.signError) return { signedTxXdr: "", error: this.signError };
    return { signedTxXdr: this.signedTxXdr, signerAddress: this.signerAddress };
  }

  install() {
    setWalletAdapter(this);
  }

  restore() {
    setWalletAdapter(null);
  }
}
