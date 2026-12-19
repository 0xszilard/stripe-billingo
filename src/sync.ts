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
  /** On the Stripe invoice: ID of the refund or dispute that cancelled the Billingo invoice. */
  cancelledBy: "billingoCancelledBy",
  /**
   * On a Stripe refund or dispute: the manual action kind reported for it,
   * so a redelivered event does not report it again.
   */
  reportedAction: "billingoReportedAction",
  /** On a Stripe refund: set once the refund's failure was reported. */
  failureReported: "billingoFailureReported",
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

export type ManualAction =
  | ReversalManualAction
  | RefundFailedManualAction
  | TaxMismatchManualAction
  | EmailNotSentManualAction;

type ReversalSource =
  | { kind: "refund"; object: Stripe.Refund }
  | { kind: "dispute"; object: Stripe.Dispute };

/**
 * A refund or lost dispute that was not applied to Billingo automatically.
 *
 * - `partial_refund`, `partial_dispute`: less than the amount paid on the
 *   invoice was reversed. Issue a modifier invoice.
 * - `no_billingo_document`: the whole amount was reversed, but no Billingo
 *   invoice exists for the Stripe invoice, for example because it was paid
 *   before this integration ran. If a Billingo invoice is created for it
 *   later, cancel it yourself.
 */
export interface ReversalManualAction {
  kind: "partial_refund" | "partial_dispute" | "no_billingo_document";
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
 * A refund failed after this library acted on it. The customer kept the
 * money, so the Billingo side needs undoing by hand.
 *
 * - `previousAction: "cancelled"`: the Billingo invoice was cancelled. A
 *   storno cannot be undone: issue a new invoice.
 * - `previousAction: "partial_refund"`: a partial refund was reported. If
 *   a modifier invoice was issued for it, reverse it.
 * - `previousAction: "no_billingo_document"`: a full refund was reported
 *   for an invoice with no Billingo invoice. Invoice it if it needs one.
 */
export interface RefundFailedManualAction {
  kind: "refund_failed";
  invoice: Stripe.Invoice;
  refund: Stripe.Refund;
  previousAction: "cancelled" | "partial_refund" | "no_billingo_document";
  /** The Billingo invoice, if one exists. */
  billingoDocumentId: number | null;
  /** The storno document, when previousAction is "cancelled". */
  billingoCancellationId: number | null;
  /** The request options used for Stripe calls, e.g. a connected account. */
  requestOptions?: Stripe.RequestOptions;
}

/**
 * With `sendEmail`, a Billingo invoice or storno document was created but
 * could not be emailed to the customer. Send it from Billingo yourself.
 */
export interface EmailNotSentManualAction {
  kind: "email_not_sent";
  invoice: Stripe.Invoice;
  /** The Billingo document that was not sent, or null if Billingo returned none. */
  billingoDocumentId: number | null;
  document: "invoice" | "cancellation";
  /** Why sending failed, e.g. a BillingoApiError or a missing email address. */
  error: unknown;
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
   * Called when something needs a person: a partial refund or a partially
   * lost dispute that needs a modifier invoice, a full reversal with no
   * Billingo invoice to cancel, tax Stripe calculated that does not match
   * the VAT rule, and an email that could not be sent. Check `action.kind`.
   */
  onManualActionRequired: (action: ManualAction) => void | Promise<void>;
  /**
   * Email new Billingo invoices and storno documents to the customer
   * through Billingo, at the invoice's customer email. Default false.
   */
  sendEmail?: boolean;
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
  /**
   * Billingo payment method by Stripe payment method type, e.g.
   * `{ klarna: "aruhitel" }`. Merged over DEFAULT_PAYMENT_METHODS.
   */
  paymentMethods?: Partial<Record<string, BillingoPaymentMethod>>;
  /**
   * Used when the Stripe payment method type has no mapping, or the
   * invoice was paid outside Stripe. Default "online_bankcard".
   */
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
        | "already_cancelled"
        /** A manual action for this refund or dispute was already reported. */
        | "already_reported"
        /** A failed refund this library had not acted on. */
        | "not_handled";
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
  "refund.failed",
  "charge.dispute.closed",
] as const;

/**
 * Billingo payment method by Stripe payment method type (the charge's
 * `payment_method_details.type`). Types not listed here use the
 * `paymentMethod` option. Card wallets such as Apple Pay are `card`.
 */
export const DEFAULT_PAYMENT_METHODS: Readonly<
  Record<string, BillingoPaymentMethod>
> = {
  card: "online_bankcard",
  link: "online_bankcard",
  card_present: "bankcard",
  interac_present: "bankcard",
  paypal: "paypal",
  customer_balance: "wire_transfer",
  sepa_debit: "wire_transfer",
  bacs_debit: "wire_transfer",
  us_bank_account: "wire_transfer",
  acss_debit: "wire_transfer",
  au_becs_debit: "wire_transfer",
};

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
  const paymentMethods: Partial<Record<string, BillingoPaymentMethod>> = {
    ...DEFAULT_PAYMENT_METHODS,
    ...config.paymentMethods,
  };
  const defaultCountry = config.defaultCountry ?? "HU";
  const timeZone = config.timeZone ?? "Europe/Budapest";
  const cancellationReason =
    config.cancellationReason ?? defaultCancellationReason;
  const shouldInvoice = config.shouldInvoice ?? (() => true);
  const invoiceZeroAmounts = config.invoiceZeroAmounts ?? false;
  const sendEmail = config.sendEmail ?? false;
  if (sendEmail && !billingo.sendDocument)
    throw new Error("sendEmail needs a BillingoApi with sendDocument");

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

  /**
   * With sendEmail, emails a Billingo document to the invoice's customer.
   * A failure is reported, not thrown: the document already exists, and a
   * retried webhook would not send it again.
   */
  async function emailDocument(
    invoice: Stripe.Invoice,
    documentId: number | undefined,
    document: EmailNotSentManualAction["document"],
    options?: Stripe.RequestOptions,
  ) {
    if (!sendEmail) return;
    try {
      if (!documentId)
        throw new Error(`Billingo returned the ${document} without ID`);
      const email =
        invoice.customer_email ?? (await getCustomer(invoice, options)).email;
      if (!email)
        throw new Error(`Stripe invoice ${invoice.id} has no customer email`);
      await billingo.sendDocument!(documentId, [email]);
    } catch (error) {
      await config.onManualActionRequired({
        kind: "email_not_sent",
        invoice,
        billingoDocumentId: documentId ?? null,
        document,
        error,
        requestOptions: options,
      });
    }
  }

  /**
   * The Billingo payment method for how the invoice was paid in Stripe, or
   * the paymentMethod fallback.
   */
  async function getPaymentMethod(
    invoice: Stripe.Invoice,
    options?: Stripe.RequestOptions,
  ): Promise<BillingoPaymentMethod> {
    const payments = await stripe.invoicePayments.list(
      {
        invoice: invoiceId(invoice),
        status: "paid",
        expand: [
          "data.payment.payment_intent.latest_charge",
          "data.payment.charge",
        ],
      },
      options,
    );
    for (const { payment } of payments.data) {
      const intent = payment.payment_intent;
      const charge =
        payment.charge ??
        (intent && typeof intent !== "string" ? intent.latest_charge : null);
      const type =
        charge && typeof charge !== "string"
          ? charge.payment_method_details?.type
          : undefined;
      if (type) return paymentMethods[type] ?? paymentMethod;
    }
    return paymentMethod;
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

    // Billingo issues the document today. The invoice is already paid, so
    // the due date is today unless Stripe's due date is later; never
    // earlier than the issue date, which a retry days later would give.
    const issueDate = formatDate(Date.now() / 1000, timeZone);
    const stripeDueDate = invoice.due_date
      ? formatDate(invoice.due_date, timeZone)
      : issueDate;
    const dueDate = stripeDueDate > issueDate ? stripeDueDate : issueDate;

    const [partnerId, rule, blockId, itemName, conversionRate, method] =
      await Promise.all([
        getOrCreatePartner(invoice, options),
        config.vatRules({ country, invoice }),
        resolve(config.blockId, invoice),
        resolve(config.itemName, invoice),
        getConversionRate(currency, fulfillmentDate),
        getPaymentMethod(invoice, options),
      ]);

    const document = await billingo.createDocument({
      vendor_id: id,
      partner_id: partnerId,
      block_id: blockId,
      type: "invoice",
      fulfillment_date: fulfillmentDate,
      due_date: dueDate,
      payment_method: method,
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

    await emailDocument(invoice, document.id, "invoice", options);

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

  /** The Stripe invoice a PaymentIntent paid, or null. */
  async function findInvoice(
    paymentIntentId: string,
    options?: Stripe.RequestOptions,
  ): Promise<Stripe.Invoice | null> {
    const payments = await stripe.invoicePayments.list(
      {
        payment: { type: "payment_intent", payment_intent: paymentIntentId },
        expand: ["data.invoice"],
      },
      options,
    );
    const ref = payments.data[0]?.invoice;
    return ref && typeof ref !== "string" && !ref.deleted
      ? (ref as Stripe.Invoice)
      : null;
  }

  /**
   * Re-reads a refund or dispute. An event carries the object as it was
   * when the event was created, so a redelivered event lacks metadata
   * written while handling it the first time.
   */
  function retrieveSource(
    source: ReversalSource,
    options?: Stripe.RequestOptions,
  ): Promise<{ metadata: Stripe.Metadata | null }> {
    return source.kind === "refund"
      ? stripe.refunds.retrieve(source.object.id, undefined, options)
      : stripe.disputes.retrieve(source.object.id, undefined, options);
  }

  async function updateSourceMetadata(
    source: ReversalSource,
    metadata: Stripe.MetadataParam,
    options?: Stripe.RequestOptions,
  ) {
    if (source.kind === "refund")
      await stripe.refunds.update(source.object.id, { metadata }, options);
    else await stripe.disputes.update(source.object.id, { metadata }, options);
  }

  async function reverse(
    source: ReversalSource,
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    const { object } = source;
    const paymentIntentId = idOf(object.payment_intent);
    if (!paymentIntentId)
      return { status: "skipped", reason: "no_payment_intent" };

    const invoice = await findInvoice(paymentIntentId, options);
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

    // Reports once per refund or dispute: the kind is written to its
    // metadata after the callback returns, and checked before calling it.
    const report = async (
      kind: ReversalManualAction["kind"],
    ): Promise<ReversalResult> => {
      const current = await retrieveSource(source, options);
      if (current.metadata?.[METADATA_KEYS.reportedAction])
        return { status: "skipped", reason: "already_reported" };

      await config.onManualActionRequired({
        kind,
        invoice,
        billingoDocumentId: documentId,
        amountPaid: invoice.amount_paid,
        amountReversed: object.amount,
        currency: object.currency,
        ...(source.kind === "refund"
          ? { refund: source.object }
          : { dispute: source.object }),
        requestOptions: options,
      });
      await updateSourceMetadata(
        source,
        { [METADATA_KEYS.reportedAction]: kind },
        options,
      );
      return { status: "manual_action_required", documentId, invoice };
    };

    // A single reversal of everything paid on the invoice cancels it.
    // Comparing with the charge instead would cancel an invoice paid in
    // several payments when only one of them is reversed. Anything smaller
    // needs a modifier invoice, which a person issues.
    if (object.amount !== invoice.amount_paid)
      return report(
        source.kind === "refund" ? "partial_refund" : "partial_dispute",
      );
    if (!documentId) return report("no_billingo_document");

    const cancellation = await billingo.cancelDocument(documentId, {
      cancellation_reason: cancellationReason({
        kind: source.kind,
        reason: object.reason,
      }),
    });

    await stripe.invoices.update(
      id,
      {
        metadata: {
          [METADATA_KEYS.cancellationId]: String(cancellation.id ?? documentId),
          [METADATA_KEYS.cancelledBy]: object.id,
        },
      },
      options,
    );

    await emailDocument(invoice, cancellation.id, "cancellation", options);

    return { status: "cancelled", documentId, cancellation, invoice };
  }

  /**
   * Reports a refund that failed after this library cancelled the Billingo
   * invoice for it or reported it. A storno cannot be undone, so a person
   * re-issues the invoice. Reports each refund once.
   */
  async function handleRefundFailed(
    refund: Stripe.Refund,
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    const current = await stripe.refunds.retrieve(refund.id, undefined, options);
    if (current.metadata?.[METADATA_KEYS.failureReported])
      return { status: "skipped", reason: "already_reported" };

    const paymentIntentId = idOf(refund.payment_intent);
    if (!paymentIntentId)
      return { status: "skipped", reason: "no_payment_intent" };
    const invoice = await findInvoice(paymentIntentId, options);
    if (!invoice) return { status: "skipped", reason: "no_invoice" };

    const cancelled =
      invoice.metadata?.[METADATA_KEYS.cancelledBy] === refund.id;
    const reported = current.metadata?.[METADATA_KEYS.reportedAction];
    const previousAction: RefundFailedManualAction["previousAction"] | null =
      cancelled
        ? "cancelled"
        : reported === "partial_refund" || reported === "no_billingo_document"
          ? reported
          : null;
    if (!previousAction) return { status: "skipped", reason: "not_handled" };

    const documentId = parseId(invoice.metadata?.[METADATA_KEYS.documentId]);
    await config.onManualActionRequired({
      kind: "refund_failed",
      invoice,
      refund: current,
      previousAction,
      billingoDocumentId: documentId,
      billingoCancellationId: cancelled
        ? parseId(invoice.metadata?.[METADATA_KEYS.cancellationId])
        : null,
      requestOptions: options,
    });
    await stripe.refunds.update(
      refund.id,
      { metadata: { [METADATA_KEYS.failureReported]: "true" } },
      options,
    );

    return { status: "manual_action_required", documentId, invoice };
  }

  /**
   * Cancels the Billingo invoice on a full refund, or reports a partial one.
   * A refund that fails afterwards is reported.
   */
  async function handleRefund(
    refund: Stripe.Refund,
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    if (refund.status === "failed") return handleRefundFailed(refund, options);
    if (refund.status !== "succeeded")
      return { status: "skipped", reason: "not_succeeded" };

    return reverse({ kind: "refund", object: refund }, options);
  }

  /** Cancels the Billingo invoice when a dispute over the whole amount paid is lost. */
  async function handleDisputeClosed(
    dispute: Stripe.Dispute,
    options?: Stripe.RequestOptions,
  ): Promise<ReversalResult> {
    if (dispute.status !== "lost")
      return { status: "skipped", reason: "not_lost" };

    return reverse({ kind: "dispute", object: dispute }, options);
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
      case "refund.failed":
        return handleRefund(event.data.object, options);

      case "refund.updated": {
        // A refund created as pending succeeds or fails later. Act only on
        // the update that changed its status, not on metadata changes.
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
