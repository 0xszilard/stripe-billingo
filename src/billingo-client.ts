import type {
  BillingoCancellation,
  BillingoDocument,
  BillingoDocumentInsert,
  BillingoPartner,
} from "./types";

/** The Billingo calls this library makes. Pass your own implementation to mock or wrap them. */
export interface BillingoApi {
  createPartner(partner: BillingoPartner): Promise<BillingoPartner>;
  createDocument(document: BillingoDocumentInsert): Promise<BillingoDocument>;
  /** Returns null when no document has this vendor ID. */
  getDocumentByVendorId(vendorId: string): Promise<BillingoDocument | null>;
  cancelDocument(
    id: number,
    body?: BillingoCancellation,
  ): Promise<BillingoDocument>;
  /** Returns how many units of `to` one unit of `from` is worth. */
  getConversionRate(from: string, to: string, date?: string): Promise<number>;
  /**
   * Emails a document to the given addresses. Optional, so custom
   * implementations written before it existed still work; required for
   * `sendEmail`.
   */
  sendDocument?(id: number, emails: string[]): Promise<void>;
}

export class BillingoApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "BillingoApiError";
  }
}

export interface BillingoClientOptions {
  apiKey: string;
  /** Defaults to https://api.billingo.hu/v3 */
  baseUrl?: string;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://api.billingo.hu/v3";

/** A minimal Billingo API v3 client for the endpoints this library uses. */
export class BillingoClient implements BillingoApi {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BillingoClientOptions) {
    if (!options.apiKey) throw new Error("Billingo API key is required");
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (!fetchImpl)
      throw new Error("No fetch implementation found. Pass one as `fetch`.");

    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
  }

  createPartner(partner: BillingoPartner) {
    return this.request<BillingoPartner>("POST", "/partners", { body: partner });
  }

  createDocument(document: BillingoDocumentInsert) {
    return this.request<BillingoDocument>("POST", "/documents", {
      body: document,
    });
  }

  async getDocumentByVendorId(vendorId: string) {
    try {
      return await this.request<BillingoDocument>(
        "GET",
        `/documents/vendor/${encodeURIComponent(vendorId)}`,
      );
    } catch (error) {
      if (error instanceof BillingoApiError && error.status === 404)
        return null;
      throw error;
    }
  }

  cancelDocument(id: number, body?: BillingoCancellation) {
    return this.request<BillingoDocument>("POST", `/documents/${id}/cancel`, {
      body: body ?? {},
    });
  }

  async sendDocument(id: number, emails: string[]) {
    await this.request("POST", `/documents/${id}/send`, { body: { emails } });
  }

  async getConversionRate(from: string, to: string, date?: string) {
    const data = await this.request<{ conversation_rate?: number }>(
      "GET",
      "/currencies",
      { query: { from, to, date } },
    );
    // The Billingo API spells this field "conversation_rate".
    const rate = data?.conversation_rate;
    if (typeof rate !== "number")
      throw new Error(`Billingo returned no conversion rate for ${from}/${to}`);
    return rate;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    init: { body?: unknown; query?: Record<string, string | undefined> } = {},
  ): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }

    const headers: Record<string, string> = {
      "X-API-KEY": this.apiKey,
      Accept: "application/json",
    };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });

    const text = await res.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok)
      throw new BillingoApiError(
        `Billingo ${method} ${path} failed with status ${res.status}`,
        res.status,
        data,
      );

    return data as T;
  }
}
