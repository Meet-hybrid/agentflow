/** Fakes for the two things a page talks to: the AgentFlow API and the user's wallet. */
import { Account, Asset, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

export const TESTNET = "Test SDF Network ; September 2015";

export interface FakeApiReply {
  status?: number;
  body?: unknown;
  /** Runs when the request arrives, for a request that changes later replies. */
  effect?: () => void;
}

export interface ApiCall {
  method: string;
  /** Path and query, without the API origin. */
  path: string;
  body?: unknown;
  headers: Headers;
}

const key = (method: string, path: string) => `${method.toUpperCase()} ${path}`;

/** An error reply in the API's own shape. */
export function apiError(status: number, message: string, code = "ERROR"): FakeApiReply {
  return { status, body: { error: { code, message } } };
}

export class FakeApi {
  readonly calls: ApiCall[] = [];
  /** Requests no test prepared a reply for. Tests must end with none. */
  readonly unexpected: string[] = [];
  private replies = new Map<string, FakeApiReply[]>();
  private gates = new Map<string, Promise<void>>();
  private streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  private originalFetch = globalThis.fetch;

  /**
   * Sets the replies for one request, used in order; the last one repeats.
   * A path without a query answers any query that has no reply of its own.
   */
  reply(method: string, path: string, ...replies: FakeApiReply[]) {
    this.replies.set(key(method, path), replies);
  }

  /** Keeps a request waiting until the returned function is called. */
  hold(method: string, path: string): () => void {
    let release = () => {};
    this.gates.set(
      key(method, path),
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    return release;
  }

  /** Requests sent to one endpoint; the query is ignored unless `path` has one. */
  sent(method: string, path: string): ApiCall[] {
    return this.calls.filter(
      (call) =>
        call.method === method.toUpperCase() &&
        (call.path === path || call.path.split("?")[0] === path),
    );
  }

  /** Sends a live update on a task's event stream. */
  pushTaskEvent(taskId: string) {
    const stream = this.streams.get(`/tasks/${taskId}/events`);
    if (!stream) throw new Error(`task ${taskId} has no open event stream`);
    stream.enqueue(new TextEncoder().encode("id: 1\nevent: task\ndata: {}\n\n"));
  }

  install() {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.pathname + url.search;
      if (/^\/tasks\/[^/]+\/events$/.test(url.pathname)) return this.openStream(url.pathname, init);
      this.calls.push({
        method,
        path,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        headers: new Headers(init?.headers),
      });
      const id = this.replies.has(key(method, path))
        ? key(method, path)
        : key(method, url.pathname);
      const replies = this.replies.get(id);
      const reply = replies && replies.length > 1 ? replies.shift() : replies?.[0];
      reply?.effect?.();
      await this.gates.get(id);
      if (!reply) {
        this.unexpected.push(key(method, path));
        return Response.json(
          { error: { code: "NOT_FOUND", message: `no fake reply for ${method} ${path}` } },
          { status: 404 },
        );
      }
      return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
  }

  restore() {
    globalThis.fetch = this.originalFetch;
  }

  private openStream(path: string, init?: RequestInit): Response {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.streams.set(path, controller);
        init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }
}

/**
 * Stands in for the wallet extension behind Stellar Wallets Kit. It signs with a
 * throwaway key, so the app's own network, signer and signature checks all run.
 */
export class FakeWallet {
  readonly keypair = Keypair.random();
  /** The key that really signs; change it to sign as somebody else. */
  signingKey = this.keypair;
  /** The account the wallet reports; change it to switch accounts. */
  address = this.keypair.publicKey();
  networkPassphrase = TESTNET;
  networkName = "TESTNET";
  /** Error the wallet raises when asked to connect, such as a missing extension. */
  connectError: unknown = null;
  /** Error the wallet raises when asked to sign, such as a rejection. */
  signError: unknown = null;
  /** Every transaction the wallet signed. */
  readonly signed: { xdr: string; signedXdr: string }[] = [];

  async authModal() {
    if (this.connectError) throw this.connectError;
    return { address: this.address };
  }

  async fetchAddress() {
    return { address: this.address };
  }

  async getNetwork() {
    return { network: this.networkName, networkPassphrase: this.networkPassphrase };
  }

  async signTransaction(xdr: string, options: { networkPassphrase: string }) {
    if (this.signError) throw this.signError;
    const transaction = TransactionBuilder.fromXDR(xdr, options.networkPassphrase);
    transaction.sign(this.signingKey);
    const signedXdr = transaction.toXDR();
    this.signed.push({ xdr, signedXdr });
    return { signedTxXdr: signedXdr, signerAddress: undefined };
  }
}

/** An unsigned testnet transaction from `source`, as the API would prepare it. */
export function unsignedTransaction(source: string): string {
  return new TransactionBuilder(new Account(source, "1"), {
    fee: "100",
    networkPassphrase: TESTNET,
  })
    .addOperation(
      Operation.payment({ destination: source, asset: Asset.native(), amount: "0.0000001" }),
    )
    .setTimeout(0)
    .build()
    .toXDR();
}
