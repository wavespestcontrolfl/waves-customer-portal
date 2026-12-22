import { cleanSearchInput } from "@search-query";

// The status words staff type (or say) in the Invoices search bar, and the list's own status
// filter each one means. "archived" is a place, not a status.
const STATUS_WORDS = [
  ["past[ -]?due|overdue", "overdue"],
  ["needs? (?:a )?receipts?", "needs_receipt"],
  ["not paid|unpaid|outstanding", "unpaid"],
  ["pre-?paid", "prepaid"],
  ["paid", "paid"],
  ["drafts?", "draft"],
  ["scheduled", "scheduled"],
  ["sent", "sent"],
  ["viewed", "viewed"],
  ["processing", "processing"],
  ["void(?:ed)?", "void"],
  ["refunded", "refunded"],
  ["archived?", "archived"],
];

// Whole words only: "paid" inside an email address or a hyphenated name is ordinary text.
const wholeWord = (pattern) =>
  new RegExp(`(^|[\\s,.])(?:${pattern})(?=[\\s,]|\\.(?:\\s|$)|$)`, "i");
const WORDS = STATUS_WORDS.map(([pattern, status]) => ({ re: wholeWord(pattern), status }));

/**
 * Splits a search into its status and the text left to match:
 * "overdue smith" -> { status: "overdue", archived: false, text: "smith" }.
 * The list filters by one status, so the first one typed counts and a second stays text.
 */
export function splitInvoiceStatusWords(search) {
  const cleaned = cleanSearchInput(search);
  const found = WORDS.map(({ re, status }) => ({ re, status, at: cleaned.search(re) })).filter((word) => word.at >= 0);
  const archived = found.find((word) => word.status === "archived");
  const first = found.filter((word) => word !== archived).sort((a, b) => a.at - b.at)[0];
  const used = [archived, first].filter(Boolean);
  if (!used.length) return { status: "", archived: false, text: cleaned };
  const text = used
    .reduce((rest, word) => rest.replace(word.re, "$1 "), cleaned)
    .replace(/(^|\s)invoices?(?=[\s,.]|$)/gi, "$1") // "overdue invoices"
    .replace(/(^|\s)[,.]+(?=\s|$)/g, "$1") // the full stop dictation adds
    .replace(/\s+/g, " ")
    .trim();
  return { status: first?.status || "", archived: Boolean(archived), text };
}
