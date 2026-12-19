[![npm](https://img.shields.io/npm/v/stripe-billingo)](https://www.npmjs.com/package/stripe-billingo)

# stripe-billingo

Creates [Billingo](https://www.billingo.hu) invoices from paid Stripe invoices. When everything paid on an invoice is refunded, or a dispute over it is lost, it cancels (storno) the Billingo invoice.

- `invoice.paid`: creates the Billingo partner and invoice, with VAT treatment picked by the customer's country and tax ID. Presets cover subject-exempt sellers and VAT-registered sellers, with or without OSS.
- Full refund or lost dispute: cancels the Billingo invoice. A refund that fails afterwards is reported, since a storno cannot be undone.
- Partial refund or partially lost dispute: calls your `onManualActionRequired` callback, because a modifier invoice needs a person.
- Stripe-calculated tax that does not match your VAT rule: creates the invoice for the amount Stripe charged and calls `onManualActionRequired` so a person can check it.
- With `sendEmail: true`, Billingo emails the invoice and the storno document to the customer.

No runtime dependencies. `stripe` (v18 or later) is a peer dependency. Billingo API v3 is called with `fetch`, so it runs on Node 18+, Bun, Deno and edge runtimes.

## Install

```sh
npm install stripe-billingo stripe
```

## Usage

```ts
import Stripe from "stripe";
import {
  createStripeBillingo,
  hungarianVatRegisteredRules,
} from "stripe-billingo";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const billingo = createStripeBillingo({
  stripe,
  billingo: { apiKey: process.env.BILLINGO_API_KEY! },
  blockId: 123456, // Billingo invoice block (számlatömb)
  itemName: "Online kurzus és platform hozzáférés",
  vatRules: hungarianVatRegisteredRules({ oss: true }), // see "VAT rules"
  onManualActionRequired: async (action) => {
    // Send to Slack, email, a task queue, etc.
    if (action.kind === "tax_mismatch") {
      console.warn(
        `Stripe invoice ${action.invoice.number}: Stripe charged ${action.stripeTaxRate}% tax,`,
        `Billingo invoice ${action.billingoDocumentId} uses ${action.rule.vat}`,
      );
      return;
    }
    console.warn(
      `${action.kind}: issue a modifier invoice for Stripe invoice ${action.invoice.number}`,
      `(Billingo document ${action.billingoDocumentId})`,
    );
  },
});
```

### Webhook endpoint (Next.js route handler)

```ts
export async function POST(req: Request) {
  const event = stripe.webhooks.constructEvent(
    await req.text(),
    req.headers.get("stripe-signature")!,
    process.env.STRIPE_WEBHOOK_SECRET!,
  );

  await billingo.handleEvent(event);
  return Response.json({ received: true });
}
```

Subscribe the endpoint to the events in `HANDLED_EVENTS`: `invoice.paid`, `refund.created`, `refund.updated`, `refund.failed` and `charge.dispute.closed`. Other events return `{ status: "ignored" }`.

Both `refund.created` and `refund.updated` are needed. Most card refunds are `succeeded` when created and never change status, so `refund.created` is their only event. Other refunds start `pending` and succeed or fail later, in a `refund.updated`. A refund can also look succeeded and fail minutes later, which sends `refund.failed`.

If `handleEvent` throws, return a non-2xx status so Stripe retries the event.

### Calling the steps directly

```ts
await billingo.createInvoice("in_123"); // or a Stripe.Invoice
await billingo.handleRefund(refund);
await billingo.handleDisputeClosed(dispute);
```

Each takes optional Stripe request options as its last argument, for example `{ stripeAccount: "acct_123" }`. `handleEvent` sets them from `event.context` or `event.account` for events from connected accounts.

Every method returns a result object with a `status`: `created`, `exists`, `cancelled`, `manual_action_required`, `skipped` (with a `reason`) or `ignored`.

## Configuration

| Option | Required | Default | Description |
| --- | --- | --- | --- |
| `stripe` | yes | | A `Stripe` instance. |
| `billingo` | yes | | `{ apiKey, baseUrl? }`, or your own `BillingoApi` implementation. |
| `blockId` | yes | | Billingo invoice block ID, or `(invoice) => number`. |
| `itemName` | yes | | Line item name, or `(invoice) => string`. |
| `vatRules` | yes | | `({ country, invoice }) => VatRule`. See below. |
| `onManualActionRequired` | yes | | Called when something needs a person. Check `action.kind`. See [Manual actions](#manual-actions). |
| `sendEmail` | no | `false` | Email new invoices and storno documents to the customer through Billingo, at the Stripe invoice's customer email. |
| `shouldInvoice` | no | all invoices | `(invoice) => boolean`. Return `false` to leave an invoice out, for example one issued by another legal entity. Applied to refunds and disputes too. |
| `invoiceZeroAmounts` | no | `false` | Also invoice paid invoices with an `amount_paid` of 0, such as a trial's first invoice or one covered by a 100% coupon. By default they are skipped with reason `zero_amount`. |
| `unit` | no | `"db"` | Line item unit. |
| `language` | no | `"hu"` | Invoice language. |
| `paymentMethods` | no | `DEFAULT_PAYMENT_METHODS` | Billingo payment method by Stripe payment method type, merged over the defaults. See [Payment methods](#payment-methods). |
| `paymentMethod` | no | `"online_bankcard"` | Fallback for Stripe payment method types without a mapping, and for invoices paid outside Stripe. |
| `defaultCountry` | no | `"HU"` | Used when the invoice has no customer address. |
| `timeZone` | no | `"Europe/Budapest"` | Time zone for fulfillment and due dates. |
| `cancellationReason` | no | `"Vásárlástól való elállás / <reason>"` | `({ kind, reason }) => string`. |

## Manual actions

`onManualActionRequired` receives an action with one of these kinds:

| `kind` | When | What to do |
| --- | --- | --- |
| `partial_refund`, `partial_dispute` | Less than the amount paid on the invoice was refunded or lost in a dispute. This includes fully refunding one of several payments on an invoice. | Issue a modifier invoice in Billingo. |
| `no_billingo_document` | Everything paid was refunded or lost, but no Billingo invoice exists for the Stripe invoice, for example because it was paid before this integration ran. | Nothing to cancel. If a Billingo invoice is created for it later, cancel it yourself. |
| `tax_mismatch` | Stripe's tax does not match the VAT rule. See [Invoices with Stripe-calculated tax](#invoices-with-stripe-calculated-tax). | Check the rule and the invoice. |
| `refund_failed` | A refund failed after the library acted on it. `previousAction` says what it did: `cancelled`, `partial_refund` or `no_billingo_document`. | For `cancelled`, issue a new invoice: a storno cannot be undone. For `partial_refund`, reverse the modifier invoice if you issued one. |
| `email_not_sent` | With `sendEmail`, the invoice (`document: "invoice"`) or storno (`document: "cancellation"`) was created but could not be emailed. `error` says why, for example a Billingo error or no customer email. | Send it from Billingo. |

Reversal actions carry `amountPaid` and `amountReversed` in minor units, and the `refund` or `dispute`.

Each refund or dispute is reported once. After `onManualActionRequired` returns, the library writes the reported kind to the refund's or dispute's metadata and checks it before reporting again, so a redelivered event returns `{ status: "skipped", reason: "already_reported" }`. If the callback throws, nothing is written and the retried event reports again. A failed email is reported, not thrown: the document already exists, so a retried webhook would not send it again.

## Payment methods

The Billingo payment method comes from how the Stripe invoice was paid: the charge's `payment_method_details.type`, mapped through `DEFAULT_PAYMENT_METHODS`:

| Stripe type | Billingo |
| --- | --- |
| `card` (including Apple Pay and Google Pay), `link` | `online_bankcard` |
| `card_present`, `interac_present` | `bankcard` |
| `paypal` | `paypal` |
| `customer_balance` (bank transfer), `sepa_debit`, `bacs_debit`, `us_bank_account`, `acss_debit`, `au_becs_debit` | `wire_transfer` |

Other types, and invoices paid outside Stripe, use `paymentMethod` (default `online_bankcard`). Add or change mappings with `paymentMethods`:

```ts
paymentMethods: { klarna: "aruhitel", sepa_debit: "levonas" },
```

## Dates

The fulfillment date is the day the Stripe invoice was paid, in `timeZone`. Billingo issues the document on the day it is created. The due date is the issue date, or Stripe's due date when that is later, so it is never before the issue date, even when a webhook is retried days later.

## VAT rules

A `VatRule` sets the Billingo VAT code, the optional exemption entitlement, the invoice comment, and whether Billingo reports the invoice to NAV Online Számla:

```ts
interface VatRule {
  vat: BillingoVat; // "27%", "19%", "AAM", "AM", "ÁTHK", ...
  entitlement?: BillingoEntitlement; // "AAM", "EUFAD37", "HO", ...
  comment?: string;
  reportToNav: boolean;
  notReportedReason?: "dont_send_foreign" | "dont_send_oss" | "dont_send_other";
}
```

The line item is sent to Billingo as a gross price: the invoice's `amount_paid`, which is what the customer paid with VAT included. Billingo works out the net amount and the VAT from the rule's rate. For exempt and out-of-scope codes, gross and net are the same.

The package includes two presets.

### VAT-registered seller (with or without OSS)

`hungarianVatRegisteredRules` is for a VAT-registered Hungarian seller of services, such as online courses or other electronically supplied services:

```ts
vatRules: hungarianVatRegisteredRules({
  oss: true, // registered for the One-Stop Shop union scheme
}),
```

| Customer | VAT | Entitlement | Reported to NAV |
| --- | --- | --- | --- |
| Hungary (consumer or business) | `27%` | | yes |
| Other EU, business with a VAT number | `ÁTHK` (reverse charge) | `EUFAD37` | yes |
| Other EU, consumer, `oss: true` | Customer country's rate, e.g. `19%` for DE | | no (`dont_send_oss`) |
| Other EU, consumer, `oss: false` | `27%` | | yes |
| Outside the EU | `ÁTHK` | `HO` | yes |

Set `oss: false` while your cross-border sales to EU consumers stay under the EUR 10,000 yearly threshold and you have not opted into OSS.

Options:

| Option | Default | Description |
| --- | --- | --- |
| `oss` | (required) | Whether you are registered for OSS. |
| `ossRates` | `EU_STANDARD_VAT_RATES` | Override the rate for some countries, e.g. `{ DE: "7%" }` for a reduced rate. |
| `domesticVat` | `"27%"` | VAT for Hungarian customers, and for EU consumers without OSS. |
| `isBusiness` | has an `eu_vat` tax ID | `({ country, invoice }) => boolean`. Decides whether an EU customer gets reverse charge. |
| `comments` | | Override the invoice comment for `domestic`, `reverseCharge`, `oss`, `euConsumer` or `nonEu`. |

`EU_STANDARD_VAT_RATES` holds each member state's standard rate as of 2026. Rates change, and some countries apply a reduced rate to some services. Check the rates for what you sell.

The customer's VAT number comes from the tax IDs on the Stripe invoice. Stripe copies them onto the invoice at finalization but does not check them against VIES there. Validate the number before the invoice is finalized, for example with Stripe's tax ID verification, or check it in `isBusiness`.

### Invoices with Stripe-calculated tax

When Stripe calculated tax on the invoice (Stripe Tax or tax rates, so `total_taxes` is not empty), the Billingo invoice is still created for `amount_paid`, the amount Stripe charged. The library then compares Stripe's tax with the tax the rule's rate gives on the same net amount. If they differ by more than 1%, it calls `onManualActionRequired` with:

```ts
{
  kind: "tax_mismatch",
  invoice,             // the Stripe invoice
  billingoDocumentId,  // the Billingo invoice that was created
  amountPaid,          // minor units, VAT included
  currency,
  rule,                // the VatRule the Billingo invoice used
  stripeTaxAmount,     // minor units
  expectedTaxAmount,   // minor units, from the rule's rate
  stripeTaxRate,       // percent of the net amount, e.g. 27
  requestOptions,
}
```

A 0 tax from Stripe matches a rule without a rate, such as reverse charge (`ÁTHK`). The Billingo invoice uses the rule's rate, so on a mismatch its net amount differs from Stripe's. Fix the rule or the Stripe tax settings, and issue a modifier invoice if needed. The callback runs after the invoice is created: if it throws, a retried webhook finds the invoice and does not call it again.

### Subject-exempt seller in the EU SME scheme

`hungarianSubjectExemptRules` is for a Hungarian seller under subject-based VAT exemption (alanyi adómentesség) who is also registered in the EU SME scheme:

| Customer country | VAT | Entitlement | Reported to NAV |
| --- | --- | --- | --- |
| Hungary | `AAM` | | yes |
| In `smeCountries` | `AM` | `AAM` | no |
| Other EU | `AAM` | | yes |
| Outside the EU | `ÁTHK` | `HO` | yes |

### Your own rules

For any other setup, write your own resolver:

```ts
vatRules: ({ country }) =>
  country === "HU"
    ? { vat: "27%", reportToNav: true }
    : { vat: "ÁTHK", entitlement: "HO", reportToNav: true },
```

This library does not give tax advice. Check your VAT rules with your accountant.

## How it stays consistent

IDs are stored in Stripe metadata:

| Key | On | Value |
| --- | --- | --- |
| `billingoDocumentId` | invoice | Billingo invoice ID |
| `billingoCancellationId` | invoice | Billingo storno document ID |
| `billingoPartnerId` | customer | Billingo partner ID |
| `billingoPartnerTaxCode` | customer | Tax number the Billingo partner was created with |
| `billingoCancelledBy` | invoice | ID of the refund or dispute that cancelled the Billingo invoice |
| `billingoReportedAction` | refund, dispute | Manual action kind reported for it |
| `billingoFailureReported` | refund | Set once the refund's failure was reported |

The Stripe invoice ID is also sent to Billingo as `vendor_id`. Before creating an invoice, the library checks both, so a retried webhook does not create a second Billingo invoice, even when an earlier attempt created the document but failed to write its ID back to Stripe.

Two deliveries of the same event processed at the same moment can still race. If your endpoint can receive concurrent duplicates, deduplicate events by `event.id` before calling `handleEvent`.

## Limitations

- One line item per invoice, priced at the invoice's `amount_paid` as a gross amount, VAT included.
- The Billingo partner's tax number comes from the invoice's customer tax IDs. A `hu_tin` makes the partner `HAS_TAX_NUMBER`. Any other tax ID, preferring `eu_vat`, makes it `FOREIGN`. Without one, the partner is `NO_TAX_NUMBER`. A Hungarian business needs a `hu_tin` tax ID in Stripe, since an `HU` EU VAT number alone is not its domestic tax number.
- The Billingo partner is created once per Stripe customer and reused. When the customer's tax ID changes, a new partner is created. Later address changes in Stripe are not copied to Billingo.
- A refund cancels the invoice only when that single refund covers everything paid on the invoice. Several partial refunds that add up to the full amount each trigger `onManualActionRequired`.
- The conversion rate to HUF is Billingo's rate on the fulfillment date, the day the Stripe invoice was paid in `timeZone`.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

## License

MIT
