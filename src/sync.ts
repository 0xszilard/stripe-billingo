import type Stripe from "stripe";
import { BillingoClient, type BillingoApi } from "./billingo-client";
import type {
  BillingoDocument,
  BillingoLanguage,
  BillingoPartner,
  BillingoPaymentMethod,
} from "./types";
import { vatPercent, type VatRule, type VatRuleResolver } from "./vat";
import { formatDate, idOf, parseId, toMajorUnits } from "./utils";

/** Metadata keys written to Stripe objects. */
export const METADATA_KEYS = {
  /** On the Stripe invoice: ID of the Billingo invoice. */
  documentId: "billingoDocumentId",
  /** On the Stripe invoice: ID of the Billingo cancellation (storno) document. */
  cancellationId: "billingoCancellationId",
  /** On the Stripe customer: ID of the Billingo partner. */
  partnerId: "billingoPartnerId",
  /**
   * On the Stripe customer: tax number the Billingo partner was created
   * with. When the invoice's tax ID differs, a new partner is created.
   */
  partnerTaxCode: "billingoPartnerTaxCode",
} as const;

/**
 * Billingo partner tax fields from the customer tax IDs on a Stripe
 * invoice. A `hu_tin` is a Hungarian tax number; any other tax ID, such as
 * an EU VAT number from another member state, makes the partner foreign.
 */
export function partnerTaxInfo(
  invoice: Stripe.Invoice,
): Pick<BillingoPartner, "tax_type" | "taxcode"> {
  const ids = (invoice.customer_tax_ids ?? []).filter(
    (id): id is typeof id & { value: string } => !!id.value,
  );

  const huTin = ids.find((id) => id.type === "hu_tin");
  if (huTin) return { tax_type: "HAS_TAX_NUMBER", taxcode: huTin.value };

  const foreign = ids.filter(
    (id) =>
      id.type !== "hu_tin" &&
      !(id.type === "eu_vat" && /^HU/i.test(id.value)),
  );
  const preferred = foreign.find((id) => id.type === "eu_vat") ?? foreign[0];
  if (preferred) return { tax_type: "FOREIGN", taxcode: preferred.value };

  return { tax_type: "NO_TAX_NUMBER" };
}

type Resolvable<T> = T | ((invoice: Stripe.Invoice) => T | Promise<T>);

export type ManualAction = ReversalManualAction | TaxMismatchManualAction;

/** A partial refund or partially lost dispute that needs a modifier invoice. */
export interface ReversalManualAction {
  kind: "partial_refund" | "partial_dispute";
  /** The Stripe invoice the reversed payment belongs to. */
  invoice: Stripe.Invoice;
  /** The Billingo invoice that needs a modifier document, if one was found. */
  billingoDocumentId: number | null;
  /** Amount paid on the invoice, in minor units. */
  amountPaid: number;
  /** Amount refunded or lost in the dispute, in minor units. */
  amountReversed: number;
  currency: string;
  refund?: Stripe.Refund;
  dispute?: Stripe.Dispute;
  /** The request options used for Stripe calls, e.g. a connected account. */
  requestOptions?: Stripe.RequestOptions;
}

/**
 * The tax Stripe calculated on the invoice does not match the VAT rule's
 * rate. The Billingo invoice was still created, for the amount the
 * customer paid, at the rule's rate. Check it, and issue a modifier
 * invoice if the rule was wrong.
 */
export interface TaxMismatchManualAction {
  kind: "tax_mismatch";
  invoice: Stripe.Invoice;
  /** The Billingo invoice that was created. */
  billingoDocumentId: number;
  /** Amount paid on the invoice, VAT included, in minor units. */
  amountPaid: number;
  currency: string;
  /** The VAT rule the Billingo invoice was created with. */
  rule: VatRule;
  /** Tax Stripe calculated, in minor units. */
  stripeTaxAmount: number;
  /** Tax the rule's rate gives on the same net amount, in minor units. */
  expectedTaxAmount: number;
  /** Stripe's tax as a percentage of the net amount, or null when the net amount is 0. */
  stripeTaxRate: number | null;
  /** The request options used for Stripe calls, e.g. a connected account. */
  requestOptions?: Stripe.RequestOptions;
}

/**
 * Compares the tax Stripe calculated with the VAT rule's rate. Returns
 * null when they agree, or when Stripe calculated no tax on the invoice.
 */
function findTaxMismatch(invoice: Stripe.Invoice, rule: VatRule) {
  const taxes = invoice.total_taxes;
  if (!taxes?.length) return null;

  const stripeTaxAmount = taxes.reduce((sum, tax) => sum + tax.amount, 0);
  const net = invoice.total_excluding_tax ?? invoice.total - stripeTaxAmount;
  const expectedTaxAmount = Math.round((net * vatPercent(rule.vat)) / 100);
  // Stripe rounds tax per line item, so allow a small difference.
  const tolerance = Math.max(1, Math.round(stripeTaxAmount * 0.01));
  if (Math.abs(expectedTaxAmount - stripeTaxAmount) <= tolerance) return null;

  return {
    stripeTaxAmount,
    expectedTaxAmount,
    stripeTaxRate:
      net > 0 ? Math.round((stripeTaxAmount / net) * 10000) / 100 : null,
  };
}

export interface StripeBillingoConfig {
  stripe: Stripe;
  /** A Billingo API key, or your own BillingoApi implementation. */
  billingo: { apiKey: string; baseUrl?: string } | BillingoApi;
  /** Billingo invoice block (számlatömb) ID. */
  blockId: Resolvable<number>;
  /** Decides the VAT treatment from the customer's country. */
  vatRules: VatRuleResolver;
  /** Name of the single line item on the Billingo invoice. */
  itemName: Resolvable<string>;
  /**
   * Called when a partial refund or a partially lost dispute needs a
   * modifier invoice, which this library does not create, and when the tax
   * Stripe calculated does not match the VAT rule.
   */
  onManualActionRequired: (action: ManualAction) => void | Promise<void>;
  /**
   * Return false to leave an invoice out of Billingo, for example invoices
   * issued by another legal entity. Also applied to refunds and disputes.
   */
  shouldInvoice?: (invoice: Stripe.Invoice) => boolean | Promise<boolean>;
  /**
   * Create Billingo invoices for paid invoices with an amount_paid of 0,
   * such as the first invoice of a trial or one covered by a 100% coupon.
   * Default false: they are skipped with reason "zero_amount".
   */
  invoiceZeroAmounts?: boolean;
  /** Line item unit. Default "db". */
  unit?: string;
  /** Invoice language. Default "hu". */
  language?: BillingoLanguage;
  /** Default "online_bankcard". */
  paymentMethod?: BillingoPaymentMethod;
  /** Used when the invoice has no customer address. Default "HU". */
  defaultCountry?: string;
  /** Time zone for fulfillment and due dates. Default "Europe/Budapest". */
  timeZone?: string;
  /** Text of the cancellation reason on the storno document. */
  cancellationReason?: (input: {
    kind: "refund" | "dispute";
    reason: string | null;
  }) => string;
}

export type CreateInvoiceResult =
  | { status: "created"; documentId: number; document: BillingoDocument; invoice: Stripe.Invoice }
  | { status: "exists"; documentId: number; invoice: Stripe.Invoice }
  | { status: "skipped"; reason: "not_paid" | "zero_amount" | "filtered"; invoice: Stripe.Invoice };

export type ReversalResult =
  | { status: "cancelled"; documentId: number; cancellation: BillingoDocument; invoice: Stripe.Invoice }
  | { status: "manual_action_required"; documentId: number | null; invoice: Stripe.Invoice }
  | {
      status: "skipped";
      reason:
        | "not_succeeded"
        | "not_lost"
        | "no_payment_intent"
        | "no_invoice"
        | "filtered"
        | "already_cancelled";
    };

export type HandleEventResult =
  | CreateInvoiceResult
  | ReversalResult
  | { status: "ignored" };

/** Stripe events handleEvent acts on. Subscribe your webhook endpoint to these. */
export const HANDLED_EVENTS = [
  "invoice.paid",
  "refund.created",
  "refund.updated",
  "charge.dispute.closed",
] as const;

const defaultCancellationReason = ({ reason }: { reason: string | null }) =>
  reason ? `Vásárlástól való elállás / ${reason}` : "Vásárlástól való elállás";

export function createStripeBillingo(config: StripeBillingoConfig) {
  const { stripe } = config;
  const billingo: BillingoApi =
    "apiKey" in config.billingo
      ? new BillingoClient(config.billingo)
      : config.billingo;

  const unit = config.unit ?? "db";
  const language = config.language ?? "hu";
  const paymentMethod = config.paymentMethod ?? "online_bankcard";
  const defaultCountry = config.defaultCountry ?? "HU";
  const timeZone = config.timeZone ?? "Europe/Budapest";
  const cancellationReason =
    config.cancellationReason ?? defaultCancellationReason;
  const shouldInvoice = config.shouldInvoice ?? (() => true);
  const invoiceZeroAmounts = config.invoiceZeroAmounts ?? false;

  const resolve = async <T>(value: Resolvable<T>, invoice: Stripe.Invoice) =>
    typeof value === "function"
      ? (value as (invoice: Stripe.Invoice) => T | Promise<T>)(invoice)
      : value;

  const invoiceId = (invoice: Stripe.Invoice) => {
    if (!invoice.id) throw new Error("Stripe invoice has no ID");
    return invoice.id;
  };

  async function getCustomer(
    invoice: Stripe.Invoice,
    options?: Stripe.RequestOptions,
  ): Promise<Stripe.Customer> {
    const ref = invoice.customer;
    if (!ref) throw new Error(`Stripe invoice ${invoice.id} has no customer`);

    const customer =
      typeof ref === "string"
        ? await stripe.customers.retrieve(ref, undefined, options)
        : ref;
    if (customer.deleted)
      throw new Error(`Customer of Stripe invoice ${invoice.id} is deleted`);
    return customer;
  }

  async function getOrCreatePartner(
    invoice: Stripe.Invoice,
    options?: Stripe.RequestOptions,
  ): Promise<number> {
    const customer = await getCustomer(invoice, options);
    const tax = partnerTaxInfo(invoice);
    const taxCode = tax.taxcode ?? "";

    const cached = parseId(customer.metadata?.[METADATA_KEYS.partnerId]);
    const cachedTaxCode =
      customer.metadata?.[METADATA_KEYS.partnerTaxCode] ?? "";
    if (cached && cachedTaxCode === taxCode) return cached;

    const address = invoice.customer_address;
    const partner = await billingo.createPartner({
      name: invoice.customer_name ?? customer.name ?? "",
      address: {
        country_code: (address?.country ?? defaultCountry).toUpperCase(),
        post_code: address?.postal_code ?? "",
        city: address?.city ?? "",
        address: `${address?.line1 ?? ""} ${address?.line2 ?? ""}`.trim(),
      },
      emails: [invoice.customer_email ?? customer.email].filter(
        (email): email is string => !!email,
      ),
      phone: invoice.customer_phone ?? customer.phone ?? undefined,
      ...tax,
    });

    if (!partner.id) throw new Error("Billingo returned a partner without ID");

    await stripe.customers.update(
      customer.id,
      {
        metadata: {
          [METADATA_KEYS.partnerId]: String(partner.id),
          // An empty string removes the key in Stripe.
          [METADATA_KEYS.partnerTaxCode]: taxCode,
        },
      },
      options,
    );

    return partner.id;
  }

  /** The rate on the fulfillment date, which the VAT in HUF is converted at. */
  async function getConversionRate(currency: string, date: string) {
    if (currency === "HUF") return 1;
    return billingo.getConversionRate(currency, "HUF", date);
  }

  /**
   * Creates a Billingo invoice for a paid Stripe invoice. Safe to call more
   * than once: the Billingo document ID is stored on the Stripe invoice, and
   * the Stripe invoice ID is sent to Billingo as vendor_id.
   */
  async function createInvoice(
    invoiceOrId: Stripe.Invoice | string,
    options?: Stripe.RequestOptions,
  ): Promise<CreateInvoiceResult> {
    const invoice =
      typeof invoiceOrId === "string"
        ? await stripe.invoices.retrieve(
            invoiceOrId,
            { expand: ["customer"] },
            options,
          )
        : invoiceOrId;
    const id = invoiceId(invoice);

    if (invoice.status !== "paid")
      return { status: "skipped", reason: "not_paid", invoice };
    if (invoice.amount_paid === 0 && !invoiceZeroAmounts)
      return { status: "skipped", reason: "zero_amount", invoice };
    if (!(await shouldInvoice(invoice)))
      return { status: "skipped", reason: "filtered", invoice };

    const storedId = parseId(invoice.metadata?.[METADATA_KEYS.documentId]);
    if (storedId) return { status: "exists", documentId: storedId, invoice };

    // Covers a previous run that created the document but failed to write
    // the ID back to Stripe.
    const existing = await billingo.getDocumentByVendorId(id);
    if (existing?.id) {
      await stripe.invoices.update(
        id,
        { metadata: { [METADATA_KEYS.documentId]: String(existing.id) } },
        options,
      );
      return { status: "exists", documentId: existing.id, invoice };
    }

    const country = (
      invoice.customer_address?.country ?? defaultCountry
    ).toUpperCase();
    const currency = invoice.currency.toUpperCase();
    const fulfillmentDate = formatDate(
      invoice.status_transitions?.paid_at ?? invoice.created,
      timeZone,
    );

    const [partnerId, rule, blockId, itemName, conversionRate] =
      await Promise.all([
        getOrCreatePartner(invoice, options),
        config.vatRules({ country, invoice }),
        resolve(config.blockId, invoice),
        resolve(config.itemName, invoice),
        getConversionRate(currency, fulfillmentDate),
      ]);

    const document = await billingo.createDocument({
      vendor_id: id,
      partner_id: partnerId,
      block_id: blockId,
      type: "invoice",
      fulfillment_date: fulfillmentDate,
      due_date: formatDate(invoice.due_date ?? invoice.created, timeZone),
      payment_method: paymentMethod,
      language,
      currency,
      conversion_rate: conversionRate,
      electronic: true,
      paid: true,
      comment: rule.comment,
      items: [
        {
          name: itemName,
          unit_price: toMajorUnits(invoice.amount_paid, currency),
          quantity: 1,
          unit,
          // amount_paid is what the customer paid, VAT included.
          unit_price_type: "gross",
          vat: rule.vat,
          ...(rule.entitlement && { entitlement: rule.entitlement }),
        },
      ],
      settings: {
        round: "none",
        no_send_onlineszamla_by_user: !rule.reportToNav,
        ...(!rule.reportToNav &&
          rule.notReportedReason && {
            dont_send_to_nav_reason: rule.notReportedReason,
          }),
        order_number: invoice.number ?? "",
        selected_type: "invoice",
      },
    });

    if (!document.id)
      throw new Error("Billingo returned a document without ID");

    await stripe.invoices.update(
      id,
      { metadata: { [METADATA_KEYS.documentId]: String(document.id) } },
      options,
    );

    // Invoices with Stripe-calculated tax keep the amount Stripe charged.
    // A rate that disagrees with the rule is reported, not corrected.
    const mismatch = findTaxMismatch(invoice, rule);
    if (mismatch)
      await config.onManualActionRequired({
        kind: "tax_mismatch",
        invoice,
        billingoDocumentId: document.id,
        amountPaid: invoice.amount_paid,
        currency: invoice.currency,
        rule,
        ...mismatch,
        requestOptions: options,
      });

    return { status: "created", documentId: document.id, document, invoice };
  }

  async function reverse(
    input: {
      kind: "refund" | "dispute";
      paymentIntent: string | { id: string } | null;
      charge: string | { id: string } | null;
      amount: number;
      currency: string;
      reason: string | null;
      refund?: Stripe.Refund;
      dispute?: Stripe.Dispute;
    },
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    const paymentIntentId = idOf(input.paymentIntent);
    if (!paymentIntentId)
      return { status: "skipped", reason: "no_payment_intent" };

    const chargeId = idOf(input.charge);
    if (!chargeId) throw new Error(`Stripe ${input.kind} has no charge`);

    const payments = await stripe.invoicePayments.list(
      {
        payment: { type: "payment_intent", payment_intent: paymentIntentId },
        expand: ["data.invoice"],
      },
      options,
    );
    const ref = payments.data[0]?.invoice;
    const invoice =
      ref && typeof ref !== "string" && !ref.deleted
        ? (ref as Stripe.Invoice)
        : null;

    if (!invoice) return { status: "skipped", reason: "no_invoice" };
    if (!(await shouldInvoice(invoice)))
      return { status: "skipped", reason: "filtered" };
    if (invoice.metadata?.[METADATA_KEYS.cancellationId])
      return { status: "skipped", reason: "already_cancelled" };

    const id = invoiceId(invoice);
    const documentId =
      parseId(invoice.metadata?.[METADATA_KEYS.documentId]) ??
      (await billingo.getDocumentByVendorId(id))?.id ??
      null;

    const charge = await stripe.charges.retrieve(chargeId, undefined, options);

    // A single reversal of the whole charge cancels the invoice. Anything
    // smaller needs a modifier invoice, which a person issues.
    if (input.amount === charge.amount) {
      if (!documentId)
        throw new Error(`No Billingo document found for Stripe invoice ${id}`);

      const cancellation = await billingo.cancelDocument(documentId, {
        cancellation_reason: cancellationReason({
          kind: input.kind,
          reason: input.reason,
        }),
      });

      await stripe.invoices.update(
        id,
        {
          metadata: {
            [METADATA_KEYS.cancellationId]: String(cancellation.id ?? documentId),
          },
        },
        options,
      );

      return { status: "cancelled", documentId, cancellation, invoice };
    }

    await config.onManualActionRequired({
      kind: input.kind === "refund" ? "partial_refund" : "partial_dispute",
      invoice,
      billingoDocumentId: documentId,
      amountPaid: invoice.amount_paid,
      amountReversed: input.amount,
      currency: input.currency,
      refund: input.refund,
      dispute: input.dispute,
      requestOptions: options,
    });

    return { status: "manual_action_required", documentId, invoice };
  }

  /** Cancels the Billingo invoice on a full refund, or reports a partial one. */
  async function handleRefund(
    refund: Stripe.Refund,
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    if (refund.status !== "succeeded")
      return { status: "skipped", reason: "not_succeeded" };

    return reverse(
      {
        kind: "refund",
        paymentIntent: refund.payment_intent,
        charge: refund.charge,
        amount: refund.amount,
        currency: refund.currency,
        reason: refund.reason,
        refund,
      },
      options,
    );
  }

  /** Cancels the Billingo invoice when a dispute over the whole charge is lost. */
  async function handleDisputeClosed(
    dispute: Stripe.Dispute,
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    if (dispute.status !== "lost")
      return { status: "skipped", reason: "not_lost" };

    return reverse(
      {
        kind: "dispute",
        paymentIntent: dispute.payment_intent,
        charge: dispute.charge,
        amount: dispute.amount,
        currency: dispute.currency,
        reason: dispute.reason,
        dispute,
      },
      options,
    );
  }

  /**
   * Routes a verified Stripe webhook event. Events from connected accounts
   * are handled in that account's context.
   */
  async function handleEvent(event: Stripe.Event): Promise<HandleEventResult> {
    const options: Stripe.RequestOptions | undefined = event.context
      ? { stripeContext: event.context }
      : event.account
        ? { stripeAccount: event.account }
        : undefined;

    switch (event.type) {
      case "invoice.paid":
        return createInvoice(invoiceId(event.data.object), options);

      case "refund.created":
        return handleRefund(event.data.object, options);

      case "refund.updated": {
        // A refund created as pending succeeds later. Act only on the update
        // that changed its status, so each refund is handled once.
        if (!("status" in (event.data.previous_attributes ?? {})))
          return { status: "ignored" };
        return handleRefund(event.data.object, options);
      }

      case "charge.dispute.closed":
        return handleDisputeClosed(event.data.object, options);

      default:
        return { status: "ignored" };
    }
  }

  return {
    createInvoice,
    handleRefund,
    handleDisputeClosed,
    handleEvent,
    billingo,
  };
}

export type StripeBillingo = ReturnType<typeof createStripeBillingo>;
