import { describe, expect, it, vi } from "vitest";
import { BillingoApiError, BillingoClient } from "../src";

function mockFetch(status: number, body: unknown) {
  return vi.fn(
    async (_url: URL | RequestInfo, _init?: RequestInit) =>
      new Response(body === undefined ? "" : JSON.stringify(body), { status }),
  );
}

describe("BillingoClient", () => {
  it("sends the API key and JSON body", async () => {
    const fetch = mockFetch(201, { id: 1 });
    const client = new BillingoClient({ apiKey: "key", fetch });

    await client.createPartner({ name: "A" });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.billingo.hu/v3/partners");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      "X-API-KEY": "key",
      "Content-Type": "application/json",
    });
    expect(init?.body).toBe(JSON.stringify({ name: "A" }));
  });

  it("reads the conversion rate", async () => {
    const fetch = mockFetch(200, { conversation_rate: 390.5 });
    const client = new BillingoClient({ apiKey: "key", fetch });

    await expect(client.getConversionRate("EUR", "HUF")).resolves.toBe(390.5);
    expect(String(fetch.mock.calls[0]![0])).toBe(
      "https://api.billingo.hu/v3/currencies?from=EUR&to=HUF",
    );
  });

  it("sends a document to the given emails", async () => {
    const fetch = mockFetch(200, { emails: ["a@example.com"] });
    const client = new BillingoClient({ apiKey: "key", fetch });

    await client.sendDocument(777, ["a@example.com"]);

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.billingo.hu/v3/documents/777/send");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ emails: ["a@example.com"] }));
  });

  it("returns null for an unknown vendor ID", async () => {
    const client = new BillingoClient({
      apiKey: "key",
      fetch: mockFetch(404, { error: { message: "Not found" } }),
    });

    await expect(client.getDocumentByVendorId("in_1")).resolves.toBeNull();
  });

  it("throws BillingoApiError with status and body", async () => {
    const client = new BillingoClient({
      apiKey: "key",
      fetch: mockFetch(422, { errors: ["bad"] }),
    });

    const error = await client.cancelDocument(1).catch((e) => e);
    expect(error).toBeInstanceOf(BillingoApiError);
    expect(error).toMatchObject({ status: 422, body: { errors: ["bad"] } });
  });

  it("requires an API key", () => {
    expect(() => new BillingoClient({ apiKey: "" })).toThrow("API key");
  });
});
