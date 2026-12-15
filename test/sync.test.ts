import { describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import {
  createStripeBillingo,
  hungarianSubjectExemptRules,
  hungarianVatRegisteredRules,
} from "../src";
import { makeBillingo, makeInvoice, makeStripe } from "./helpers";

function setup(
  invoice = makeInvoice(),
  extra: Partial<Parameters<typeof createStripeBillingo>[0]> = {},
  chargeAmount?: number,
) {
  const stripe = makeStripe(invoice, chargeAmount);
  const billingo = makeBillingo();
  const onManualActionRequired = vi.fn();
  const sync = createStripeBillingo({
    stripe,
    billingo,
    blockId: 42,
    itemName: "Online course",
    vatRules: hungarianSubjectExemptRules({
      smeVatNumber: "HU12345678-EX",
      smeCountries: ["AT", "DE"],
    }),
    onManualActionRequired,
    ...extra,
  });
  return { sync, stripe, billingo, onManualActionRequired };
}

describe("createInvoice", () => {
  it("creates a Billingo invoice and stores IDs on Stripe objects", async () => {
    const { sync, stripe, billingo } = setup();

    const result = await sync.createInvoice(makeInvoice());

    expect(result.status).toBe("created");
    expect(billingo.createPartner).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Test Customer",
        emails: ["customer@example.com"],
        tax_type: "NO_TAX_NUMBER",
        address: {
          country_code: "DE",
          post_code: "10115",
          city: "Berlin",
          address: "Street 1",
        },
      }),
    );
    expect(billingo.getConversionRate).toHaveBeenCalledWith(
      "EUR",
      "HUF",
      "2025-12-15",
    );
    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        vendor_id: "in_123",
        partner_id: 555,
        block_id: 42,
        type: "invoice",
        fulfillment_date: "2025-12-15",
        due_date: "2025-12-15",
        currency: "EUR",
        conversion_rate: 390.5,
        paid: true,
        items: [
          expect.objectContaining({
            name: "Online course",
            unit_price: 129,
            unit_price_type: "gross",
            vat: "AM",
            entitlement: "AAM",
          }),
        ],
        settings: expect.objectContaining({
          no_send_onlineszamla_by_user: true,
          order_number: "ABC-0001",
        }),
      }),
    );
    expect(stripe.customers.update).toHaveBeenCalledWith(
      "cus_123",
      { metadata: { billingoPartnerId: "555", billingoPartnerTaxCode: "" } },
      undefined,
    );
    expect(stripe.invoices.update).toHaveBeenCalledWith(
      "in_123",
      { metadata: { billingoDocumentId: "777" } },
      undefined,
    );
  });

  it("reuses the partner ID cached on the customer", async () => {
    const invoice = makeInvoice({
      customer: {
        id: "cus_123",
        metadata: { billingoPartnerId: "321" },
      } as unknown as Stripe.Customer,
    });
    const { sync, billingo } = setup(invoice);

    await sync.createInvoice(invoice);

    expect(billingo.createPartner).not.toHaveBeenCalled();
    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ partner_id: 321 }),
    );
  });

  it("sends the customer's tax ID to the Billingo partner", async () => {
    const eu = makeInvoice({
      customer_tax_ids: [{ type: "eu_vat", value: "DE123456789" }],
    });
    const euSetup = setup(eu);
    await euSetup.sync.createInvoice(eu);
    expect(euSetup.billingo.createPartner).toHaveBeenCalledWith(
      expect.objectContaining({ tax_type: "FOREIGN", taxcode: "DE123456789" }),
    );
    expect(euSetup.stripe.customers.update).toHaveBeenCalledWith(
      "cus_123",
      {
        metadata: {
          billingoPartnerId: "555",
          billingoPartnerTaxCode: "DE123456789",
        },
      },
      undefined,
    );

    const hu = makeInvoice({
      customer_tax_ids: [
        { type: "eu_vat", value: "HU12345678" },
        { type: "hu_tin", value: "12345678-2-42" },
      ],
    });
    const huSetup = setup(hu);
    await huSetup.sync.createInvoice(hu);
    expect(huSetup.billingo.createPartner).toHaveBeenCalledWith(
      expect.objectContaining({
        tax_type: "HAS_TAX_NUMBER",
        taxcode: "12345678-2-42",
      }),
    );
  });

  it("creates a new partner when the customer's tax ID changed", async () => {
    const invoice = makeInvoice({
      customer_tax_ids: [{ type: "eu_vat", value: "DE123456789" }],
      customer: {
        id: "cus_123",
        metadata: { billingoPartnerId: "321" },
      } as unknown as Stripe.Customer,
    });
    const { sync, billingo } = setup(invoice);

    await sync.createInvoice(invoice);

    expect(billingo.createPartner).toHaveBeenCalled();
    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ partner_id: 555 }),
    );
  });

  it("marks OSS invoices as not sent to NAV", async () => {
    const invoice = makeInvoice();
    const { sync, billingo } = setup(invoice, {
      vatRules: hungarianVatRegisteredRules({ oss: true }),
    });

    await sync.createInvoice(invoice);

    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        comment: expect.stringContaining("OSS"),
        items: [
          expect.objectContaining({
            unit_price: 129,
            unit_price_type: "gross",
            vat: "19%",
          }),
        ],
        settings: expect.objectContaining({
          no_send_onlineszamla_by_user: true,
          dont_send_to_nav_reason: "dont_send_oss",
        }),
      }),
    );
  });

  it("does nothing when the invoice already has a Billingo document", async () => {
    const invoice = makeInvoice({ metadata: { billingoDocumentId: "777" } });
    const { sync, billingo } = setup(invoice);

    const result = await sync.createInvoice(invoice);

    expect(result).toMatchObject({ status: "exists", documentId: 777 });
    expect(billingo.createDocument).not.toHaveBeenCalled();
  });

  it("recovers a document created on an earlier attempt via vendor_id", async () => {
    const { sync, stripe, billingo } = setup();
    billingo.getDocumentByVendorId.mockResolvedValueOnce({ id: 999 });

    const result = await sync.createInvoice(makeInvoice());

    expect(result).toMatchObject({ status: "exists", documentId: 999 });
    expect(billingo.createDocument).not.toHaveBeenCalled();
    expect(stripe.invoices.update).toHaveBeenCalledWith(
      "in_123",
      { metadata: { billingoDocumentId: "999" } },
      undefined,
    );
  });

  it("skips invoices rejected by shouldInvoice", async () => {
    const { sync, billingo } = setup(makeInvoice(), {
      shouldInvoice: (inv) => inv.metadata?.entity === "kft",
    });

    const result = await sync.createInvoice(makeInvoice());

    expect(result).toMatchObject({ status: "skipped", reason: "filtered" });
    expect(billingo.createDocument).not.toHaveBeenCalled();
  });

  it("skips unpaid invoices", async () => {
    const invoice = makeInvoice({ status: "open" });
    const { sync, billingo } = setup(invoice);

    const result = await sync.createInvoice(invoice);

    expect(result).toMatchObject({ status: "skipped", reason: "not_paid" });
    expect(billingo.createDocument).not.toHaveBeenCalled();
  });

  it("skips invoices with nothing paid unless configured otherwise", async () => {
    const invoice = makeInvoice({ amount_paid: 0 });
    const skipped = setup(invoice);

    const result = await skipped.sync.createInvoice(invoice);

    expect(result).toMatchObject({ status: "skipped", reason: "zero_amount" });
    expect(skipped.billingo.createDocument).not.toHaveBeenCalled();

    const included = setup(invoice, { invoiceZeroAmounts: true });
    await included.sync.createInvoice(invoice);
    expect(included.billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ unit_price: 0 })],
      }),
    );
  });

  it("uses the conversion rate of the fulfillment date, not today", async () => {
    // Paid 2025-12-14 23:30 UTC, which is 2025-12-15 in Budapest.
    const invoice = makeInvoice({
      status_transitions: { paid_at: 1765755000 } as Stripe.Invoice.StatusTransitions,
    });
    const { sync, billingo } = setup(invoice);

    await sync.createInvoice(invoice);

    expect(billingo.getConversionRate).toHaveBeenCalledWith(
      "EUR",
      "HUF",
      "2025-12-15",
    );
    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fulfillment_date: "2025-12-15" }),
    );
  });

  it("uses rate 1 for HUF and handles zero-decimal currencies", async () => {
    const huf = setup(makeInvoice({ currency: "huf", amount_paid: 1000000 }));
    await huf.sync.createInvoice(
      makeInvoice({ currency: "huf", amount_paid: 1000000 }),
    );
    expect(huf.billingo.getConversionRate).not.toHaveBeenCalled();
    expect(huf.billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        conversion_rate: 1,
        items: [expect.objectContaining({ unit_price: 10000 })],
      }),
    );

    const jpy = setup(makeInvoice({ currency: "jpy", amount_paid: 5000 }));
    await jpy.sync.createInvoice(
      makeInvoice({ currency: "jpy", amount_paid: 5000 }),
    );
    expect(jpy.billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ unit_price: 5000 })],
      }),
    );
  });
});

describe("invoices with Stripe-calculated tax", () => {
  const taxed = (country: string, taxAmount: number) =>
    makeInvoice({
      amount_paid: 10000 + taxAmount,
      total: 10000 + taxAmount,
      total_excluding_tax: 10000,
      total_taxes: [
        { amount: taxAmount, taxable_amount: 10000 },
      ] as Stripe.Invoice.TotalTax[],
      customer_address: { country } as Stripe.Address,
    });

  const run = async (invoice: Stripe.Invoice) => {
    const s = setup(invoice, {
      vatRules: hungarianVatRegisteredRules({ oss: true }),
    });
    const result = await s.sync.createInvoice(invoice);
    return { ...s, result };
  };

  it("creates the invoice for the amount paid when the rate matches", async () => {
    const { result, billingo, onManualActionRequired } = await run(
      taxed("HU", 2700),
    );

    expect(result.status).toBe("created");
    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            unit_price: 127,
            unit_price_type: "gross",
            vat: "27%",
          }),
        ],
      }),
    );
    expect(onManualActionRequired).not.toHaveBeenCalled();
  });

  it("accepts zero Stripe tax on a reverse-charge invoice", async () => {
    const invoice = taxed("DE", 0);
    invoice.customer_tax_ids = [
      { type: "eu_vat", value: "DE123456789" },
    ] as Stripe.Invoice.CustomerTaxId[];

    const { onManualActionRequired } = await run(invoice);

    expect(onManualActionRequired).not.toHaveBeenCalled();
  });

  it("still creates the invoice but reports a rate mismatch", async () => {
    // OSS rule for DE is 19%, but Stripe charged 27%.
    const invoice = taxed("DE", 2700);
    const { result, billingo, onManualActionRequired } = await run(invoice);

    expect(result.status).toBe("created");
    expect(billingo.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ unit_price: 127, vat: "19%" })],
      }),
    );
    expect(onManualActionRequired).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "tax_mismatch",
        billingoDocumentId: 777,
        amountPaid: 12700,
        stripeTaxAmount: 2700,
        expectedTaxAmount: 1900,
        stripeTaxRate: 27,
        rule: expect.objectContaining({ vat: "19%" }),
      }),
    );
  });

  it("allows a rounding difference of Stripe's per-line tax", async () => {
    const { onManualActionRequired } = await run(taxed("HU", 2701));

    expect(onManualActionRequired).not.toHaveBeenCalled();
  });
});

describe("refunds and disputes", () => {
  const refund = (amount: number, status = "succeeded") =>
    ({
      id: "re_1",
      amount,
      currency: "eur",
      status,
      reason: "requested_by_customer",
      payment_intent: "pi_1",
      charge: "ch_123",
    }) as unknown as Stripe.Refund;

  const paidInvoice = () =>
    makeInvoice({ metadata: { billingoDocumentId: "777" } });

  it("cancels the Billingo invoice on a full refund", async () => {
    const { sync, stripe, billingo } = setup(paidInvoice());

    const result = await sync.handleRefund(refund(12900));

    expect(result).toMatchObject({ status: "cancelled", documentId: 777 });
    expect(billingo.cancelDocument).toHaveBeenCalledWith(777, {
      cancellation_reason: "Vásárlástól való elállás / requested_by_customer",
    });
    expect(stripe.invoices.update).toHaveBeenCalledWith(
      "in_123",
      { metadata: { billingoCancellationId: "888" } },
      undefined,
    );
  });

  it("calls onManualActionRequired on a partial refund", async () => {
    const { sync, billingo, onManualActionRequired } = setup(paidInvoice());

    const result = await sync.handleRefund(refund(5000));

    expect(result.status).toBe("manual_action_required");
    expect(billingo.cancelDocument).not.toHaveBeenCalled();
    expect(onManualActionRequired).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "partial_refund",
        billingoDocumentId: 777,
        amountPaid: 12900,
        amountReversed: 5000,
        currency: "eur",
      }),
    );
  });

  it("ignores refunds that have not succeeded", async () => {
    const { sync, stripe } = setup(paidInvoice());

    const result = await sync.handleRefund(refund(12900, "pending"));

    expect(result).toMatchObject({ status: "skipped", reason: "not_succeeded" });
    expect(stripe.invoicePayments.list).not.toHaveBeenCalled();
  });

  it("does not cancel twice", async () => {
    const invoice = makeInvoice({
      metadata: { billingoDocumentId: "777", billingoCancellationId: "888" },
    });
    const { sync, billingo } = setup(invoice);

    const result = await sync.handleRefund(refund(12900));

    expect(result).toMatchObject({ status: "skipped", reason: "already_cancelled" });
    expect(billingo.cancelDocument).not.toHaveBeenCalled();
  });

  it("throws when a full refund has no Billingo document to cancel", async () => {
    const { sync } = setup(makeInvoice());

    await expect(sync.handleRefund(refund(12900))).rejects.toThrow(
      "No Billingo document found",
    );
  });

  it("cancels on a lost dispute over the whole charge", async () => {
    const { sync, billingo } = setup(paidInvoice());

    const result = await sync.handleDisputeClosed({
      id: "dp_1",
      status: "lost",
      amount: 12900,
      currency: "eur",
      reason: "fraudulent",
      payment_intent: "pi_1",
      charge: "ch_123",
    } as unknown as Stripe.Dispute);

    expect(result.status).toBe("cancelled");
    expect(billingo.cancelDocument).toHaveBeenCalledWith(777, {
      cancellation_reason: "Vásárlástól való elállás / fraudulent",
    });
  });

  it("ignores won disputes", async () => {
    const { sync, billingo } = setup(paidInvoice());

    const result = await sync.handleDisputeClosed({
      status: "won",
    } as unknown as Stripe.Dispute);

    expect(result).toMatchObject({ status: "skipped", reason: "not_lost" });
    expect(billingo.cancelDocument).not.toHaveBeenCalled();
  });
});

describe("handleEvent", () => {
  it("passes the connected account context to Stripe calls", async () => {
    const { sync, stripe } = setup();

    await sync.handleEvent({
      type: "invoice.paid",
      context: "acct_1",
      data: { object: { id: "in_123" } },
    } as unknown as Stripe.Event);

    expect(stripe.invoices.retrieve).toHaveBeenCalledWith(
      "in_123",
      { expand: ["customer"] },
      { stripeContext: "acct_1" },
    );
  });

  it("ignores refund.updated events that did not change the status", async () => {
    const { sync, stripe } = setup();

    const result = await sync.handleEvent({
      type: "refund.updated",
      data: {
        object: { status: "succeeded" },
        previous_attributes: { metadata: {} },
      },
    } as unknown as Stripe.Event);

    expect(result).toEqual({ status: "ignored" });
    expect(stripe.invoicePayments.list).not.toHaveBeenCalled();
  });

  it("ignores unrelated events", async () => {
    const { sync } = setup();

    const result = await sync.handleEvent({
      type: "customer.created",
      data: { object: {} },
    } as unknown as Stripe.Event);

    expect(result).toEqual({ status: "ignored" });
  });
});
