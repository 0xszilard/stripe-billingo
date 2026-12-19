import { vi } from "vitest";
import type Stripe from "stripe";
import type { BillingoApi } from "../src";

export function makeInvoice(overrides: Partial<Stripe.Invoice> = {}) {
  return {
    id: "in_123",
    object: "invoice",
    status: "paid",
    number: "ABC-0001",
    currency: "eur",
    amount_paid: 12900,
    created: 1765800000, // 2025-12-15T12:00:00Z
    due_date: null,
    status_transitions: { paid_at: 1765800000 },
    customer_name: "Test Customer",
    customer_email: "customer@example.com",
    customer_phone: null,
    customer_address: {
      country: "DE",
      postal_code: "10115",
      city: "Berlin",
      line1: "Street 1",
      line2: null,
      state: null,
    },
    customer: {
      id: "cus_123",
      object: "customer",
      metadata: {},
      name: "Test Customer",
      email: "customer@example.com",
      phone: null,
    },
    metadata: {},
    ...overrides,
  } as unknown as Stripe.Invoice;
}

/**
 * Stripe mock. invoicePayments.list returns one paid payment of the given
 * payment method type, linked to the invoice. Refunds and disputes are
 * retrieved with the metadata in `sourceMetadata`.
 */
export function makeStripe(
  invoice: Stripe.Invoice,
  { paymentMethodType = "card", sourceMetadata = {} } = {},
) {
  const stripe = {
    refunds: {
      retrieve: vi.fn(async (id: string) => ({ id, metadata: sourceMetadata })),
      update: vi.fn(async () => ({})),
    },
    disputes: {
      retrieve: vi.fn(async (id: string) => ({ id, metadata: sourceMetadata })),
      update: vi.fn(async () => ({})),
    },
    invoices: {
      retrieve: vi.fn(async () => invoice),
      update: vi.fn(async () => invoice),
    },
    customers: {
      retrieve: vi.fn(async () => invoice.customer),
      update: vi.fn(async () => ({})),
    },
    invoicePayments: {
      list: vi.fn(async () => ({
        data: [
          {
            invoice,
            status: "paid",
            payment: {
              type: "payment_intent",
              payment_intent: {
                id: "pi_1",
                latest_charge: {
                  id: "ch_123",
                  payment_method_details: { type: paymentMethodType },
                },
              },
            },
          },
        ],
      })),
    },
  };
  return stripe as typeof stripe & Stripe;
}

export function makeBillingo(): Required<BillingoApi> & {
  [K in keyof BillingoApi]-?: ReturnType<typeof vi.fn>;
} {
  return {
    createPartner: vi.fn(async () => ({ id: 555 })),
    createDocument: vi.fn(async () => ({ id: 777, invoice_number: "B-1" })),
    getDocumentByVendorId: vi.fn(async () => null),
    cancelDocument: vi.fn(async () => ({ id: 888 })),
    getConversionRate: vi.fn(async () => 390.5),
    sendDocument: vi.fn(async () => {}),
  };
}
