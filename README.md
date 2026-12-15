# stripe-billingo

Creates [Billingo](https://www.billingo.hu) invoices from paid Stripe invoices. When a whole charge is refunded or a dispute over it is lost, it cancels (storno) the Billingo invoice.

- `invoice.paid`: creates the Billingo partner and invoice, with VAT treatment picked by the customer's country.
- Full refund or lost dispute: cancels the Billingo invoice.
- Partial refund or partially lost dispute: calls your `onManualActionRequired` callback, because a modifier invoice needs a person.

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
  hungarianSubjectExemptRules,
} from "stripe-billingo";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const billingo = createStripeBillingo({
  stripe,
  billingo: { apiKey: process.env.BILLINGO_API_KEY! },
  blockId: 123456, // Billingo invoice block (számlatömb)
  itemName: "Online kurzus és platform hozzáférés",
  vatRules: hungarianSubjectExemptRules({
    smeVatNumber: "HU12345678-EX",
    smeCountries: ["AT", "DE", "FR"],
  }),
  onManualActionRequired: async (action) => {
    // Send to Slack, email, a task queue, etc.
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

Subscribe the endpoint to the events in `HANDLED_EVENTS`: `invoice.paid`, `refund.created`, `refund.updated` and `charge.dispute.closed`. Other events return `{ status: "ignored" }`.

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
| `onManualActionRequired` | yes | | Called for partial refunds and partially lost disputes. |
| `shouldInvoice` | no | all invoices | `(invoice) => boolean`. Return `false` to leave an invoice out, for example one issued by another legal entity. Applied to refunds and disputes too. |
| `unit` | no | `"db"` | Line item unit. |
| `language` | no | `"hu"` | Invoice language. |
| `paymentMethod` | no | `"online_bankcard"` | Billingo payment method. |
| `defaultCountry` | no | `"HU"` | Used when the invoice has no customer address. |
| `timeZone` | no | `"Europe/Budapest"` | Time zone for fulfillment and due dates. |
| `cancellationReason` | no | `"Vásárlástól való elállás / <reason>"` | `({ kind, reason }) => string`. |

## VAT rules

A `VatRule` sets the Billingo VAT code, the optional exemption entitlement, the invoice comment, and whether Billingo reports the invoice to NAV Online Számla:

```ts
interface VatRule {
  vat: BillingoVat; // "27%", "AAM", "AM", "ÁTHK", ...
  entitlement?: BillingoEntitlement; // "AAM", "HO", ...
  comment?: string;
  reportToNav: boolean;
}
```

The package includes one preset, `hungarianSubjectExemptRules`. It is for a Hungarian seller under subject-based VAT exemption (alanyi adómentesség) who is also registered in the EU SME scheme:

| Customer country | VAT | Entitlement | Reported to NAV |
| --- | --- | --- | --- |
| Hungary | `AAM` | | yes |
| In `smeCountries` | `AM` | `AAM` | no |
| Other EU | `AAM` | | yes |
| Outside the EU | `ÁTHK` | `HO` | yes |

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

The Stripe invoice ID is also sent to Billingo as `vendor_id`. Before creating an invoice, the library checks both, so a retried webhook does not create a second Billingo invoice, even when an earlier attempt created the document but failed to write its ID back to Stripe.

Two deliveries of the same event processed at the same moment can still race. If your endpoint can receive concurrent duplicates, deduplicate events by `event.id` before calling `handleEvent`.

## Limitations

- One line item per invoice, priced at the invoice's `amount_paid` as a net amount.
- Partners are created with tax type `NO_TAX_NUMBER`. Customer tax IDs from Stripe are not sent.
- The Billingo partner is created once per Stripe customer and reused. Later address changes in Stripe are not copied to Billingo.
- A refund cancels the invoice only when that single refund covers the whole charge. Several partial refunds that add up to the full amount each trigger `onManualActionRequired`.
- The conversion rate to HUF is Billingo's rate on the day the invoice is created.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

## License

MIT
