import type Stripe from "stripe";
import type {
  BillingoDontSendToNavReason,
  BillingoEntitlement,
  BillingoVat,
} from "./types";

/** How one invoice line is taxed and reported. */
export interface VatRule {
  vat: BillingoVat;
  entitlement?: BillingoEntitlement;
  /** Printed on the invoice as its comment, typically the legal basis of the VAT treatment. */
  comment?: string;
  /** Whether Billingo reports the invoice to NAV Online Számla. */
  reportToNav: boolean;
  /**
   * Sent to Billingo as the reason when reportToNav is false, e.g.
   * "dont_send_oss" for invoices under the One-Stop Shop scheme.
   */
  notReportedReason?: BillingoDontSendToNavReason;
}

export type VatRuleResolver = (input: {
  /** ISO 3166-1 alpha-2 country code of the customer, upper case. */
  country: string;
  invoice: Stripe.Invoice;
}) => VatRule | Promise<VatRule>;

/** EU member states, ISO 3166-1 alpha-2 (Greece is GR, as Stripe uses). */
export const EU_COUNTRIES: readonly string[] = [
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR",
  "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI",
  "SK",
];

export function isEU(country: string): boolean {
  return EU_COUNTRIES.includes(country.toUpperCase());
}

/**
 * Standard VAT rates of EU member states as Billingo VAT values, as of
 * 2026. Rates change: check them before relying on this table, and pass
 * `ossRates` to override a country.
 */
export const EU_STANDARD_VAT_RATES: Readonly<Record<string, BillingoVat>> = {
  AT: "20%", BE: "21%", BG: "20%", CY: "19%", CZ: "21%", DE: "19%",
  DK: "25%", EE: "24%", ES: "21%", FI: "25,5%", FR: "20%", GR: "24%",
  HR: "25%", HU: "27%", IE: "23%", IT: "22%", LT: "21%", LU: "17%",
  LV: "21%", MT: "18%", NL: "21%", PL: "23%", PT: "23%", RO: "21%",
  SE: "25%", SI: "22%", SK: "23%",
};

/** The rate of a Billingo VAT value in percent, e.g. 25.5 for "25,5%". Codes such as AAM or ÁTHK are 0. */
export function vatPercent(vat: BillingoVat): number {
  const match = /^(\d+(?:,\d+)?)%$/.exec(vat);
  return match ? Number(match[1]!.replace(",", ".")) : 0;
}

/** The customer's EU VAT number from the tax IDs on a Stripe invoice. */
export function euVatNumber(invoice: Stripe.Invoice): string | null {
  return (
    invoice.customer_tax_ids?.find((id) => id.type === "eu_vat" && id.value)
      ?.value ?? null
  );
}

export interface HungarianSubjectExemptOptions {
  /**
   * Your VAT number under the EU SME scheme, with the -EX suffix,
   * e.g. "HU12345678-EX". Printed on invoices to SME-scheme countries.
   */
  smeVatNumber: string;
  /**
   * Member states where you are registered for the cross-border SME
   * exemption (Directive 2006/112/EC, Art. 284). EU customers in other
   * member states are invoiced as domestic subject-exempt sales.
   */
  smeCountries: readonly string[];
  /** Override the comment printed for each case. */
  comments?: Partial<Record<"domestic" | "sme" | "eu" | "nonEu", string>>;
}

/**
 * VAT rules for a Hungarian seller under subject-based VAT exemption
 * (alanyi adómentesség) who is also registered in the EU SME scheme.
 *
 * - Hungary: AAM, reported to NAV.
 * - SME-scheme country: AM with AAM entitlement, not reported to NAV.
 * - Other EU country: AAM, reported to NAV.
 * - Outside the EU: ÁTHK with HO entitlement, reported to NAV.
 *
 * This reflects one business's setup. Check it with your accountant.
 */
export function hungarianSubjectExemptRules(
  options: HungarianSubjectExemptOptions,
): (input: Parameters<VatRuleResolver>[0]) => VatRule {
  const sme = new Set(options.smeCountries.map((c) => c.toUpperCase()));
  const comments = {
    domestic: "Alanyi adómentes / VAT Exempt",
    sme: `Alanyi mentes a 'Kisvállalkozások Közösségi Alanyi Adómentességi Rendszere' szerint / VAT exempt under Special scheme for small enterprises / (Art. 284, Directive 2006/112/EC). VAT Number: ${options.smeVatNumber}`,
    eu: "Alanyi adómentes / VAT Exempt",
    nonEu:
      "Áfa tv. területi hatályán kívüli ügylet / outside the scope of the Hungarian VAT Act",
    ...options.comments,
  };

  return ({ country }) => {
    const code = country.toUpperCase();

    if (code === "HU")
      return { vat: "AAM", comment: comments.domestic, reportToNav: true };

    if (sme.has(code))
      return {
        vat: "AM",
        entitlement: "AAM",
        comment: comments.sme,
        reportToNav: false,
      };

    if (isEU(code))
      return { vat: "AAM", comment: comments.eu, reportToNav: true };

    return {
      vat: "ÁTHK",
      entitlement: "HO",
      comment: comments.nonEu,
      reportToNav: true,
    };
  };
}

export interface HungarianVatRegisteredOptions {
  /**
   * Whether you are registered for the One-Stop Shop (OSS) union scheme.
   * With OSS, EU consumers outside Hungary are charged their own country's
   * VAT rate and the invoice is not reported to NAV. Without it, they are
   * charged Hungarian VAT, which applies while your cross-border B2C sales
   * stay under the EUR 10,000 yearly threshold.
   */
  oss: boolean;
  /** Overrides rates from EU_STANDARD_VAT_RATES, keyed by country code. */
  ossRates?: Partial<Record<string, BillingoVat>>;
  /** VAT for Hungarian customers, and for EU consumers without OSS. Default "27%". */
  domesticVat?: BillingoVat;
  /**
   * Decides whether an EU customer outside Hungary is a business, which
   * makes the sale reverse charge. Default: the invoice has an `eu_vat`
   * tax ID. Stripe does not check the number against VIES on the invoice:
   * validate it before the invoice is finalized, or check it here.
   */
  isBusiness?: (input: { country: string; invoice: Stripe.Invoice }) => boolean;
  /** Override the comment printed for each case. */
  comments?: Partial<
    Record<"domestic" | "reverseCharge" | "oss" | "euConsumer" | "nonEu", string>
  >;
}

/**
 * VAT rules for a VAT-registered Hungarian seller of services, such as
 * electronically supplied services.
 *
 * - Hungary: domesticVat (27%), reported to NAV.
 * - EU business with a VAT number: reverse charge, ÁTHK with EUFAD37
 *   entitlement (Áfa tv. 37. § (1)), reported to NAV.
 * - EU consumer, with OSS: the customer country's rate, not reported to NAV.
 * - EU consumer, without OSS: domesticVat, reported to NAV.
 * - Outside the EU: ÁTHK with HO entitlement, reported to NAV.
 *
 * Prices are sent to Billingo as gross amounts, so the VAT is taken out
 * of what the customer paid. This reflects one setup. Check it with your
 * accountant.
 */
export function hungarianVatRegisteredRules(
  options: HungarianVatRegisteredOptions,
): (input: Parameters<VatRuleResolver>[0]) => VatRule {
  const domesticVat = options.domesticVat ?? "27%";
  const ossRates: Record<string, BillingoVat | undefined> = {
    ...EU_STANDARD_VAT_RATES,
  };
  for (const [country, rate] of Object.entries(options.ossRates ?? {}))
    ossRates[country.toUpperCase()] = rate;
  const isBusiness =
    options.isBusiness ?? (({ invoice }) => euVatNumber(invoice) !== null);
  const comments = {
    reverseCharge:
      "Fordított adózás / Reverse charge (Art. 196, Directive 2006/112/EC)",
    oss: "Egyablakos ügyintézés (OSS) / VAT charged under the One-Stop Shop (OSS) scheme",
    nonEu:
      "Áfa tv. területi hatályán kívüli ügylet / outside the scope of the Hungarian VAT Act",
    ...options.comments,
  };

  return ({ country, invoice }) => {
    const code = country.toUpperCase();

    if (code === "HU")
      return { vat: domesticVat, comment: comments.domestic, reportToNav: true };

    if (isEU(code)) {
      if (isBusiness({ country: code, invoice }))
        return {
          vat: "ÁTHK",
          entitlement: "EUFAD37",
          comment: comments.reverseCharge,
          reportToNav: true,
        };

      if (!options.oss)
        return {
          vat: domesticVat,
          comment: comments.euConsumer,
          reportToNav: true,
        };

      const rate = ossRates[code];
      if (!rate) throw new Error(`No OSS VAT rate configured for ${code}`);
      return {
        vat: rate,
        comment: comments.oss,
        reportToNav: false,
        notReportedReason: "dont_send_oss",
      };
    }

    return {
      vat: "ÁTHK",
      entitlement: "HO",
      comment: comments.nonEu,
      reportToNav: true,
    };
  };
}
