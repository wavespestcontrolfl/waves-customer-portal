import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bankLabel, bankLogo, payeeLogo } from "./moneyBrands";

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
    ["Sprayer Depot", "/brands/sprayer-depot.png"],
    ["PADDLE.NET* EXAMPLE", "/brands/paddle.png"],
    ["PUBLIX #1234 BRADENTON FL", "/brands/publix.png"],
    ["PUBLIX EMPLOYEES FED CU", "/brands/publix-credit-union.png"],
    ["TD BANK PAYMENT", "/brands/td-bank.png"],
  ])("knows the brand in %s", (text, logo) => expect(payeeLogo(text)).toBe(logo));

  it.each([
    ["Zelle money sent to Chase Walmart"], ["VENMO PAYMENT target 123"], ["Chase Miller"], ["Shell Point Rd Landscaping"],
    ["On target consulting"], ["Follow ups LLC"], ["Railway Heights HOA"], ["Zoom Example"], ["Ewing Family"], ["Pat Example"],
    ["Speedway Blvd Dental"], ["Spectrum Painting"], ["Pat Culver"], ["Jiffy Lube"], ["Manatee County Landscaping"], ["Ally Example"], ["Aldi Example"],
    ["Pat Schwab"], ["Charles Schwab"], ["TD Example"], ["Example LTD Bank Supply"], ["Truist Park"], ["PNC Park"], ["PNC Bank Arts Center"],
    ["All Regions Landscaping"], ["Fifth Third Bank Stadium"], ["Fifth Third Ave Cafe"], ["Suncoast Plumbing"], ["Suncoast Credit Union Arena"],
    ["Old Navy Federal Hwy"], ["Sofi Example"], ["SoFi Stadium"], ["Huntington Beach Hotel"], ["Pat Huntington"], ["Clearview Windows"],
    ["Presidential Towing"], ["Commercial Savings Supply"], ["First Commercial & Savings Bank"], [""], [null],
  ])("leaves %s as text", (text) => expect(payeeLogo(text)).toBe(null));

  it("names only files that exist", () => {
    const paths = [...readFileSync(resolve(here, "moneyBrands.js"), "utf8").matchAll(/\b([bi])\("([^"]+)"\)/g)];
    expect(paths.length).toBeGreaterThan(50);
    for (const [, kind, file] of paths) {
      expect(existsSync(resolve(here, "../../public", kind === "b" ? "brands" : "integrations", file)), file).toBe(true);
    }
  });
});

describe("a customer's bank", () => {
  it.each([
    ["JPMORGAN CHASE BANK, NA", "/brands/chase.svg"], ["BANK OF AMERICA, N.A.", "/brands/bank-of-america.svg"],
    ["WELLS FARGO BANK, N.A.", "/brands/wells-fargo.svg"], ["CAPITAL ONE, N.A.", "/brands/capital-one.png"],
    ["ALLY BANK", "/brands/ally.png"], ["HELENA COMMUNITY CREDIT UNION", null],
    ["CHARLES SCHWAB BANK", "/brands/charles-schwab.png"], ["TD BANK, NA", "/brands/td-bank.png"], ["TRUIST BANK", "/brands/truist.png"],
    ["PNC BANK, OHIO", "/brands/pnc.png"], ["PNC BANK, NATIONAL ASSOCIATION", "/brands/pnc.png"], ["REGIONS BANK", "/brands/regions.png"],
    ["FIFTH THIRD BANK", "/brands/fifth-third.png"], ["SUNCOAST CREDIT UNION", "/brands/suncoast.png"],
    ["USAA FEDERAL SAVINGS BANK", "/brands/usaa.png"], ["NAVY FEDERAL CREDIT UNION", "/brands/navy-federal.png"],
    ["SOFI BANK, NATIONAL ASSOCIATION", "/brands/sofi.png"], ["HUNTINGTON NATIONAL BANK", "/brands/huntington.png"],
    ["PUBLIX EMPLOYEES FED CU", "/brands/publix-credit-union.png"], ["CLEARVIEW FEDERAL CREDIT UNION", "/brands/clearview.png"],
    ["COMMERCIAL & SAVINGS BANK", "/brands/commercial-savings-bank.png"],
    // No official logo we could use: the outline and the name.
    ["UNIFY FINANCIAL FEDERAL CREDIT UNION", null], ["PRESIDENTIAL BANK, FSB", null], ["COMMERCIAL SAVINGS BANK", null], ["", null], [null, null],
  ])("%s has the logo %s", (name, logo) => expect(bankLogo(name)).toBe(logo));

  it.each([
    ["SUNCOAST CREDIT UNION", "Suncoast Credit Union"], ["PNC BANK, N.A.", "PNC Bank"], ["BANK OF AMERICA, N.A.", "Bank of America"],
    ["USAA FEDERAL SAVINGS BANK", "USAA Federal Savings Bank"], ["Truist Bank", "Truist Bank"], ["CHINA BANK", "China Bank"], [null, ""],
  ])("%s is written %s", (name, label) => expect(bankLabel(name)).toBe(label));
});
