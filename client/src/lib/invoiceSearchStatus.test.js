import { describe, expect, it } from "vitest";
import { splitInvoiceStatusWords } from "./invoiceSearchStatus";

describe("status words in the Invoices search bar", () => {
  it.each([
    ["overdue", "overdue", ""],
    ["Overdue.", "overdue", ""],
    ["past due", "overdue", ""],
    ["overdue invoices", "overdue", ""],
    ["draft", "draft", ""],
    ["Drafts", "draft", ""],
    ["paid", "paid", ""],
    ["prepaid", "prepaid", ""],
    ["Unpaid Smith", "unpaid", "Smith"],
    ["not paid", "unpaid", ""],
    ["outstanding", "unpaid", ""],
    ["smith, overdue $125.00", "overdue", "smith, $125.00"],
    ["paid dec 19", "paid", "dec 19"],
    ["needs a receipt", "needs_receipt", ""],
  ])("%s", (typed, status, text) => {
    expect(splitInvoiceStatusWords(typed)).toEqual({ status, archived: false, text });
  });

  it("reads archived on its own or with a status", () => {
    expect(splitInvoiceStatusWords("archived")).toEqual({ status: "", archived: true, text: "" });
    expect(splitInvoiceStatusWords("archived paid smith")).toEqual({ status: "paid", archived: true, text: "smith" });
  });

  it.each(["smith", "paid@example.com", "Paidson", "Smith-Draft", "invoice 1042", ""])(
    'leaves "%s" as ordinary text',
    (typed) => expect(splitInvoiceStatusWords(typed)).toEqual({ status: "", archived: false, text: typed }),
  );
});
