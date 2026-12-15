import type Stripe from "stripe";
import type { BillingoEntitlement, BillingoVat } from "./types";

/** How one invoice line is taxed and reported. */
export interface VatRule {
  vat: BillingoVat;
  entitlement?: BillingoEntitlement;
  /** Printed on the invoice as its comment, typically the legal basis of the VAT treatment. */
  comment?: string;
  /** Whether Billingo reports the invoice to NAV Online Számla. */
  reportToNav: boolean;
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
