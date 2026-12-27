import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { payeeLogo } from "./moneyBrands";

const here = dirname(fileURLToPath(import.meta.url));

describe("payeeLogo", () => {
  it.each([
    ["WAWA 5123 TAMPA FL", "/brands/wawa.ico"],
    ["Debit Card Purchase - THE HOME DEPOT #0251 BRADENTON", "/brands/home-depot.ico"],
    ["LOWES #01234*", "/brands/lowes.ico"],
    ["Lowe’s", "/brands/lowes.ico"],
    ["SHELL OIL 57543", "/brands/shell.svg"],
    ["AMZN Mktp US*AB12", "/brands/amazon.ico"],
    ["AWS EMEA aws.amazon.com", "/integrations/aws.png"],
    ["Amazon Web Services", "/integrations/aws.png"],
    ["TARGET SPECIALTY PRODUCTS", "/brands/target-specialty.png"],
    ["TARGET T-1234 SARASOTA", "/brands/target.svg"],
    ["GOOGLE*ADS1234567", "/integrations/google-ads.svg"],
    ["GOOGLE *GSUITE_waves", "/integrations/google.svg"],
    ["INTUIT *QBooks Online", "/brands/quickbooks.svg"],
    ["VZWRLSS*APOCC VISB", "/brands/verizon.svg"],
    ["SiteOne", "/brands/siteone.jpg"],
    ["Capital One", "/brands/capital-one.png"],
    ["FiverrIncNew YorkNY", "/brands/fiverr.svg"],
    ["CLOUDFLARESAN FRANCISCOCA", "/integrations/cloudflare.svg"],
    ["CIRCLEK #1234567", "/brands/circle-k.ico"],
    ["RACETRAC208 VENICE, FL US", "/brands/racetrac.ico"],
    ["Debit Card Purchase - SPEEDWAY 1234 BRADENTON, FL US", "/brands/speedway.ico"],
    ["Debit Card Purchase - SQ SQUARE PAID SERVIC SQUARE COM CA", "/brands/square.ico"],
    ["ZAPIER.COM/CHARGEZAPIER.COMCA", "/brands/zapier.ico"],
    ["Sprayer Depot", "/brands/sprayer-depot.png"],
    ["PADDLE.NET* EXAMPLE", "/brands/paddle.png"],
  ])("knows the brand in %s", (text, logo) => expect(payeeLogo(text)).toBe(logo));

  it.each([
    ["Zelle money sent to Chase Walmart"], ["VENMO PAYMENT target 123"], ["Chase Miller"], ["Shell Point Rd Landscaping"],
    ["On target consulting"], ["Follow ups LLC"], ["Railway Heights HOA"], ["Zoom Example"], ["Ewing Family"], ["Pat Example"],
    ["SQ *Example Bakery"], ["Speedway Blvd Dental"], ["Spectrum Painting"], ["Pat Culver"], ["Jiffy Lube"], ["Manatee County Landscaping"], ["Ally Example"], ["Aldi Example"], [""], [null],
  ])("leaves %s as text", (text) => expect(payeeLogo(text)).toBe(null));

  it("names only files that exist", () => {
    const paths = [...readFileSync(resolve(here, "moneyBrands.js"), "utf8").matchAll(/\b([bi])\("([^"]+)"\)/g)];
    expect(paths.length).toBeGreaterThan(50);
    for (const [, kind, file] of paths) {
      expect(existsSync(resolve(here, "../../public", kind === "b" ? "brands" : "integrations", file)), file).toBe(true);
    }
  });
});
