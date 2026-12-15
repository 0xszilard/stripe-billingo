/**
 * The subset of the Billingo API v3 types this library sends and reads.
 * Values come from the Billingo OpenAPI definition.
 */

export type BillingoVat =
  | `${number}%`
  | "5,5%"
  | "7,7%"
  | "8,1%"
  | "9,5%"
  | "25,5%"
  | "AAM"
  | "AM"
  | "EU"
  | "EUK"
  | "F.AFA"
  | "FAD"
  | "K.AFA"
  | "MAA"
  | "TAM"
  | "ÁKK"
  | "ÁTHK";

export type BillingoEntitlement =
  | "AAM"
  | "ANTIQUES"
  | "ARTWORK"
  | "ATK"
  | "EAM"
  | "EUE"
  | "EUFAD37"
  | "EUFADE"
  | "HO"
  | "KBAET"
  | "NAM_1"
  | "NAM_2"
  | "SECOND_HAND"
  | "TAM"
  | "TRAVEL_AGENCY"
  | "WITHOUT_ENTITLEMENT";

/** Why an invoice is not sent to NAV Online Számla. */
export type BillingoDontSendToNavReason =
  | "dont_send_foreign"
  | "dont_send_oss"
  | "dont_send_other";

export type BillingoLanguage =
  | "de"
  | "en"
  | "fr"
  | "hr"
  | "hu"
  | "it"
  | "ro"
  | "sk"
  | "us";

export type BillingoPaymentMethod =
  | "aruhitel"
  | "bankcard"
  | "barion"
  | "barter"
  | "cash"
  | "cash_on_delivery"
  | "coupon"
  | "elore_utalas"
  | "ep_kartya"
  | "kompenzacio"
  | "levonas"
  | "online_bankcard"
  | "other"
  | "paylike"
  | "payoneer"
  | "paypal"
  | "paypal_utolag"
  | "payu"
  | "pick_pack_pont"
  | "postai_csekk"
  | "postautalvany"
  | "skrill"
  | "szep_card"
  | "transferwise"
  | "upwork"
  | "utalvany"
  | "valto"
  | "wire_transfer";

export type BillingoPartnerTaxType =
  | ""
  | "FOREIGN"
  | "HAS_TAX_NUMBER"
  | "NO_TAX_NUMBER";

export interface BillingoAddress {
  country_code: string;
  post_code: string;
  city: string;
  address: string;
}

export interface BillingoPartner {
  readonly id?: number;
  name?: string;
  address?: BillingoAddress;
  emails?: string[];
  taxcode?: string;
  phone?: string;
  tax_type?: BillingoPartnerTaxType;
}

export interface BillingoDocumentItem {
  name: string;
  unit_price: number;
  unit_price_type: "net" | "gross";
  quantity: number;
  unit: string;
  vat: BillingoVat;
  comment?: string;
  entitlement?: BillingoEntitlement;
}

export interface BillingoDocumentInsert {
  vendor_id?: string;
  partner_id: number;
  block_id: number;
  bank_account_id?: number;
  type: "invoice" | "proforma" | "draft" | "advance";
  fulfillment_date: string;
  due_date: string;
  payment_method: BillingoPaymentMethod;
  language: BillingoLanguage;
  currency: string;
  conversion_rate?: number;
  electronic?: boolean;
  paid?: boolean;
  items?: BillingoDocumentItem[];
  comment?: string;
  settings?: {
    mediated_service?: boolean;
    without_financial_fulfillment?: boolean;
    round?: "none" | "one" | "five" | "ten";
    /** @deprecated by Billingo in favor of dont_send_to_nav_reason. */
    no_send_onlineszamla_by_user?: boolean;
    dont_send_to_nav_reason?: BillingoDontSendToNavReason | null;
    order_number?: string;
    place_id?: number | null;
    instant_payment?: boolean;
    selected_type?: string;
  };
}

export interface BillingoDocument {
  id?: number;
  invoice_number?: string;
  type?: string;
  cancelled?: boolean;
  [key: string]: unknown;
}

export interface BillingoCancellation {
  cancellation_reason?: string;
  cancellation_recipients?: string;
}
