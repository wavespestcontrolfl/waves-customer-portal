// Where each SOP sits on the SOPs page: its heading, and the view the heading is in. Pest carries cockroach, termite and the
// rest (owner 2026-12-24). A heading with no view shows in All only.
import { withoutIntent } from "./fieldProductSearch";

export const SOP_VIEWS = [
  { key: "all", label: "All" },
  { key: "lawn", label: "Lawn" },
  { key: "tree-shrub", label: "Tree & Shrub" },
  { key: "pest", label: "Pest" },
];

export const SOPS_LINK = "/admin/dispatch?tab=protocols";
// Diagnose, open over the Lawn SOPs.
export const DIAGNOSE_LINK = "/admin/dispatch?tab=protocols&view=lawn&tool=Diagnose";
export const GUIDES_LINK = "/admin/dispatch?tab=protocols&view=lawn&category=guides";
/** Where one step of our protocols opens: { program, visit }, or { program, month } where each step is a month. */
export const stepLink = (step) => `${SOPS_LINK}&${new URLSearchParams(step)}`;

// What a saved link to one SOP, program or search leaves in the address.
export const SOP_LINK_PARAMS = ["view", "program", "visit", "card", "month", "serviceId", "serviceKey", "category"];

const INSECTS = "Flea, bed bug, bee and wasp";
const HEADINGS = [
  ["Lawn care", "lawn"], ["Lawn projects", "lawn"], ["Tree & shrub", "tree-shrub"], ["Palm", "tree-shrub"],
  ["General pest", "pest"], ["Cockroach", "pest"], ["Termite", "pest"], ["Rodent", "pest"], ["Mosquito", "pest"], [INSECTS, "pest"],
  ["General", null],
];
const BY_SERVICE = { pest_inspection: "General pest", wildlife_trapping: "General pest", mud_dauber_removal: INSECTS };
const BY_PROGRAM = {
  palm_injection: "Palm", pest: "General pest", cockroach: "Cockroach", termite: "Termite", rodent: "Rodent",
  flea: INSECTS, bed_bug: INSECTS, bee_wasp: INSECTS,
};
const BY_CATEGORY = { tree_shrub: "Tree & shrub", pest_control: "General pest", termite: "Termite", rodent: "Rodent", mosquito: "Mosquito" };

function headingOf(service) {
  if (service.category === "lawn_care") return service.isLawn ? "Lawn care" : "Lawn projects";
  return BY_SERVICE[service.serviceKey] || BY_PROGRAM[service.programKey] || BY_CATEGORY[service.category] || "General";
}

/** The service a link or a pest photo names: by its id or key, or else the one that shows a step of a program. */
export function namedSop(services, { id, program, visit }) {
  if (id) return services.find((service) => [service.id, service.serviceKey].includes(id));
  // A lawn service has no program until its grass is picked.
  const own = services.filter((service) => (program === "lawn" ? service.isLawn : program && service.programKey === program));
  return own.find(({ visitNumber }) => String(visitNumber) === String(visit)) || own[0];
}

/** The services of one view under their headings, in the order they came. */
export function groupSops(services, view = "all") {
  return HEADINGS.filter(([, shownIn]) => view === "all" || shownIn === view)
    .map(([title]) => ({ title, services: services.filter((service) => headingOf(service) === title) }))
    .filter((group) => group.services.length);
}

// A photo, script or checklist belongs to a service line. One with no line of its own (a centipede) is a pest, and what is said to
// every customer shows in All only.
const LINE_VIEWS = { lawn: "lawn", tree_shrub: "tree-shrub", general: "all" };
export const lineIn = (view) => ({ line }) => (LINE_VIEWS[line] || "pest") === view;

// A ?category= link, as Inventory's, opens as this search.
export const CATEGORY_WORDS = {
  pest_control: "Pest Control", lawn_care: "Lawn Care", tree_shrub: "Tree & Shrub", termite: "Termite", rodent: "Rodent", mosquito: "Mosquito",
  guides: "Guides",
};

// "Bimonthly", "bi monthly" and "Bi-Monthly" are one word here, and so are "roaches" and "roach".
const plain = (text) => text.toLowerCase().replace(/&/g, "and").replace(/-/g, "").replace(/[.,!?;:]/g, " ");
const singular = (word) => word.replace(/(ch|sh|ss|x|o)es?$/, "$1").replace(/ies$/, "y").replace(/(.)s$/, "$1");
const wordsOf = (text) => plain(text).split(/[^a-z0-9]+/).filter(Boolean);
const ASKING = /\b(?:sops?|protocols?|checklists?|steps|open|find|this month|today)\b/g;
const SMALL = ["the", "a", "an", "for", "of", "in", "on"];

/** What a typed or spoken question asks about. A small word counts only when it is all there is ("for", on the way to "formosan"). */
export function searchWords(query) {
  const words = wordsOf(plain(withoutIntent(query)).replace(ASKING, " "));
  const telling = words.filter((word) => !SMALL.includes(word));
  return (telling.length ? telling : words).map(singular);
}

/** Some texts as one, in the form `searchWords` gives, with a space on both sides of each word. */
export const folded = (parts) => ` ${wordsOf(parts.filter(Boolean).join(" ")).map(singular).join(" ")} `;

/** Whether a `folded` text has each word: as a "whole" word, at the "start" of one, or anywhere in one. "Mealy bug" fits "mealybug" too. */
export function says(text, words, how) {
  const before = how ? " " : "";
  const after = how === "whole" ? " " : "";
  const has = (word) => text.includes(before + word + after);
  return words.every(has) || has(words.join(""));
}

const carries = (parts, words) => says(folded(parts), words);

/** The services that carry every word, in their name, heading or category. A heading that lists several pests is not one of them. */
export function searchSops(services, words) {
  return services.filter((service) => {
    const heading = headingOf(service);
    return carries([service.name, heading !== INSECTS && heading, CATEGORY_WORDS[service.category]], words);
  });
}

/** The guides, scripts and checklists that carry every word, in their name or heading, or that say them in their `text`. */
export const searchSheets = (sheets, words) => sheets.filter(({ name, group, text }) => carries([name, group], words) || (text && says(text, words, "whole")));
