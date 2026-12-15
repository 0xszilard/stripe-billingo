import { describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { hungarianSubjectExemptRules } from "../src";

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
