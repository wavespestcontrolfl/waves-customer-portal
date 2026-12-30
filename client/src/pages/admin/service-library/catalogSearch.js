// One search box does the work of the catalog's old category rail, view chips and status
// buttons, so a word that used to be a filter has to filter: "monthly" never finds bi-monthly work.
import { cleanSearchInput, normalizeSearchText, stripAccents } from "@search-query";
import { filterAndRankServices, scoreServiceMatch } from "@service-search";
import { cleanName } from "./catalogLabels";
import { SERVICE_CATEGORIES, SERVICE_CATEGORY_LABELS } from "../../../constants/serviceCategories";

const STATUSES = ["active", "inactive", "archived"];
const FREQUENCY_WORDS = {
  monthly: "monthly",
  every_6_weeks: "6week",
  seasonal_feb_oct: "seasonal",
  bimonthly: "bimonthly",
  quarterly: "quarterly",
  semiannual: "semiannual",
  annual: "annual",
};
const BILLING_WORDS = { recurring: "recurring", one_time: "onetime", free: "free" };
const PRICING_WORDS = { variable: "variable", fixed: "fixed", quoted: "quoted" };
const FILTER_WORDS = new Set([
  ...Object.values(FREQUENCY_WORDS),
  ...Object.values(BILLING_WORDS),
  ...Object.values(PRICING_WORDS),
  "waveguard",
]);
// Two written words that mean one filter. Names are folded the same way as the search.
const ONE_WORD = [
  [/\bone[\s-]*time\b/g, "onetime"],
  [/\bbi[\s-]*monthly\b/g, "bimonthly"],
  [/\bsemi[\s-]*annual\b/g, "semiannual"],
  [/\b(?:every[\s-]+)?(?:6|six)[\s-]*w(?:ee)?ks?\b/g, "6week"],
  [/\bwg\b/g, "waveguard"],
];

// A service without a category, or with one the menu does not have, is listed under Other.
export const categoryOf = (service) => (SERVICE_CATEGORY_LABELS[service.category] ? service.category : "other");

export function serviceStatus(service) {
  if (service.is_archived) return "archived";
  return service.is_active === false ? "inactive" : "active";
}

const fold = (text) =>
  ONE_WORD.reduce(
    (folded, [pattern, word]) => folded.replace(pattern, word),
    stripAccents(text).toLowerCase(),
  );

// "$1,234.50" stays one word; everything else splits as the shared search splits it.
function searchWords(query) {
  const words = fold(query).replace(/\$\s+(?=\d)/g, "$").split(" ");
  return words
    .flatMap((word) => (/^\$[\d,.]*$/.test(word) ? [word] : normalizeSearchText(word).split(" ")))
    .filter((word) => word && word !== "and");
}

function filterWordsOf(service) {
  return [
    FREQUENCY_WORDS[service.frequency],
    BILLING_WORDS[service.billing_type],
    PRICING_WORDS[service.pricing_type],
    service.is_waveguard && "waveguard",
    categoryOf(service).split("_"),
  ].flat().filter(Boolean);
}

const textWords = (...texts) => normalizeSearchText(fold(texts.filter(Boolean).join(" "))).split(" ");

function hasPrice(service, text) {
  const price = Number(service.base_price || 0);
  const wanted = text.replace(/[$,]/g, "");
  return price > 0 && (!wanted || Number(wanted) === price);
}

function wordMatches(service, word) {
  if (STATUSES.includes(word)) return serviceStatus(service) === word;
  if (word.startsWith("$")) return hasPrice(service, word);
  const own = filterWordsOf(service);
  if (FILTER_WORDS.has(word)) {
    return own.includes(word) || textWords(service.name, service.short_name).includes(word);
  }
  return (
    Boolean(scoreServiceMatch(service, word, { includeDescription: true })) ||
    (word.length > 2 && [...own, serviceStatus(service)].some((text) => text.startsWith(word))) ||
    (/^\d+$/.test(word) && hasPrice(service, word))
  );
}

// Every word must match. The result keeps the catalog's own order.
export function searchCatalog(services, query) {
  const words = searchWords(cleanSearchInput(query));
  return filterAndRankServices(services, "").filter((service) =>
    words.every((word) => wordMatches(service, word)),
  );
}

const byShownName = (a, b) => cleanName(a).localeCompare(cleanName(b));

// Category sections in menu order, then what is switched off, then what is archived. A to Z inside each.
export function groupCatalog(services) {
  const groups = [
    ...SERVICE_CATEGORIES.map(({ value, label }) => ({ key: value, label, services: [] })),
    { key: "inactive", label: "Inactive", services: [] },
    { key: "archived", label: "Archived", services: [] },
  ];
  for (const service of [...services].sort(byShownName)) {
    const status = serviceStatus(service);
    const key = status === "active" ? categoryOf(service) : status;
    groups.find((group) => group.key === key).services.push(service);
  }
  return groups.filter((group) => group.services.length);
}
