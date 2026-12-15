import { describe, expect, it } from "vitest";
import type Stripe from "stripe";
import {
  EU_COUNTRIES,
  EU_STANDARD_VAT_RATES,
  hungarianSubjectExemptRules,
  hungarianVatRegisteredRules,
} from "../src";
import { vatPercent } from "../src/vat";

const rules = hungarianSubjectExemptRules({
  smeVatNumber: "HU12345678-EX",
  smeCountries: ["AT", "DE"],
});
const invoice = {} as Stripe.Invoice;

describe("hungarianSubjectExemptRules", () => {
  it("treats Hungary as domestic subject-exempt", () => {
    expect(rules({ country: "HU", invoice })).toEqual({
      vat: "AAM",
      comment: "Alanyi adómentes / VAT Exempt",
      reportToNav: true,
    });
  });

  it("uses the SME scheme in registered countries and skips NAV", () => {
    const rule = rules({ country: "de", invoice });
    expect(rule).toMatchObject({
      vat: "AM",
      entitlement: "AAM",
      reportToNav: false,
    });
    expect(rule).toHaveProperty(
      "comment",
      expect.stringContaining("VAT Number: HU12345678-EX"),
    );
  });

  it("treats other EU countries as subject-exempt", () => {
    expect(rules({ country: "IT", invoice })).toMatchObject({
      vat: "AAM",
      reportToNav: true,
    });
  });

  it("treats non-EU countries as outside the scope of the VAT Act", () => {
    expect(rules({ country: "US", invoice })).toMatchObject({
      vat: "ÁTHK",
      entitlement: "HO",
      reportToNav: true,
    });
  });

  it("allows overriding comments", () => {
    const custom = hungarianSubjectExemptRules({
      smeVatNumber: "HU12345678-EX",
      smeCountries: [],
      comments: { domestic: "Custom" },
    });
    expect(custom({ country: "HU", invoice }).comment).toBe("Custom");
  });
});

describe("hungarianVatRegisteredRules", () => {
  const business = {
    customer_tax_ids: [{ type: "eu_vat", value: "DE123456789" }],
  } as Stripe.Invoice;
  const withOss = hungarianVatRegisteredRules({ oss: true });
  const withoutOss = hungarianVatRegisteredRules({ oss: false });

  it("charges Hungarian VAT to Hungarian customers, businesses included", () => {
    expect(withOss({ country: "HU", invoice })).toEqual({
      vat: "27%",
      comment: undefined,
      reportToNav: true,
    });
    expect(withOss({ country: "HU", invoice: business })).toMatchObject({
      vat: "27%",
    });
  });

  it("reverse charges EU businesses with a VAT number", () => {
    expect(withOss({ country: "DE", invoice: business })).toMatchObject({
      vat: "ÁTHK",
      entitlement: "EUFAD37",
      comment: expect.stringContaining("Reverse charge"),
      reportToNav: true,
    });
  });

  it("charges the customer country's rate under OSS and skips NAV", () => {
    expect(withOss({ country: "fi", invoice })).toEqual({
      vat: "25,5%",
      comment: expect.stringContaining("OSS"),
      reportToNav: false,
      notReportedReason: "dont_send_oss",
    });
  });

  it("charges Hungarian VAT to EU consumers without OSS", () => {
    expect(withoutOss({ country: "DE", invoice })).toEqual({
      vat: "27%",
      comment: undefined,
      reportToNav: true,
    });
  });

  it("treats non-EU customers as outside the scope of the VAT Act", () => {
    expect(withOss({ country: "US", invoice: business })).toMatchObject({
      vat: "ÁTHK",
      entitlement: "HO",
      reportToNav: true,
    });
  });

  it("accepts rate, business test and comment overrides", () => {
    const rules = hungarianVatRegisteredRules({
      oss: true,
      domesticVat: "5%",
      ossRates: { de: "7%" },
      isBusiness: () => false,
      comments: { domestic: "Belföld" },
    });
    expect(rules({ country: "HU", invoice })).toMatchObject({
      vat: "5%",
      comment: "Belföld",
    });
    expect(rules({ country: "DE", invoice: business })).toMatchObject({
      vat: "7%",
    });
  });

  it("has a standard rate for every EU country", () => {
    expect(Object.keys(EU_STANDARD_VAT_RATES).sort()).toEqual(
      [...EU_COUNTRIES].sort(),
    );
  });
});

describe("vatPercent", () => {
  it("parses Billingo rates and treats codes as 0", () => {
    expect(vatPercent("27%")).toBe(27);
    expect(vatPercent("25,5%")).toBe(25.5);
    expect(vatPercent("ÁTHK")).toBe(0);
    expect(vatPercent("AAM")).toBe(0);
  });
});
