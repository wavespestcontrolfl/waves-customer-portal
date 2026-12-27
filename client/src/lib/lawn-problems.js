// A lawn visit's "only if you see it" products by the problem a technician sees, not by the program's own wording.
const PROBLEMS = [
  ["Weed spots", /weed spots/i], ["Sedge and kyllinga", /kyllinga|sedge/i], ["Chinch bugs", /chinch/i], ["Caterpillars", /caterpillar/i],
  ["Mole crickets", /mole cricket/i], ["Grubs", /grub/i], ["Dry spots", /dry spots/i], ["Fairy ring", /fairy ring/i],
  ["Take-all", /take-all/i], ["Large patch", /large patch/i], ["Gray leaf spot", /gray leaf spot/i], ["Root rot", /root rot/i],
  ["Dollar spot", /dollar spot/i], ["Rust", /\brust\b/i], ["Leaf spot", /leaf spot/i],
];
const wordsOf = ({ lawnDose: { reason, conditions = [] } }) => reason || conditions[0] || "";

const nameOf = (words) => PROBLEMS.find(([, test]) => test.test(words))?.[0];
/** Every problem a product's line names: "Grubs or mole crickets" is both. */
export function problemsOf(product) {
  const words = wordsOf(product);
  const each = words.split(/ or /i).map(nameOf);
  const named = each.every(Boolean) ? each : [nameOf(words)];
  return [...new Set(named)].map((name) => name || words || product.name);
}

// A pass made before anything shows is not something to see: it stands on its own.
const isPrevention = (product) => /prevention/i.test(wordsOf(product));
export const preventionsIn = (mixes) => mixes.filter(([lead]) => isPrevention(lead));

/** [{ problem, mixes }] in the order the problems are listed above. */
export function byProblem(mixes) {
  const groups = new Map();
  for (const mix of mixes.filter(([lead]) => !isPrevention(lead))) {
    for (const problem of problemsOf(mix[0])) groups.set(problem, [...(groups.get(problem) || []), mix]);
  }
  const place = (problem) => { const i = PROBLEMS.findIndex(([name]) => name === problem); return i < 0 ? PROBLEMS.length : i; };
  return [...groups].map(([problem, list]) => ({ problem, mixes: list })).sort((a, b) => place(a.problem) - place(b.problem));
}

const FOR_CUSTOMER = /\b(irrigation|watering|watered in|water (?:it )?in|mow|mowing)\b/i;
const NOTHING_TO_DO = /^no water-in needed$/i;
const WETTING_AGENT = /wetting agent$/i;

/** What a mix's notes ask of the technician and of the customer. */
export function instructionsOf(mix) {
  const all = [...new Set(mix.flatMap(({ lawnDose }) => [...(lawnDose.conditions || []), ...lawnDose.notes]))]
    .filter((text) => !NOTHING_TO_DO.test(text) && !(mix.length > 1 && text.startsWith("Tank mix with")) && !WETTING_AGENT.test(text))
    .map((text) => text.replace(/^mornings$/i, "Recommended mornings").replace(/^every (?=\d)/i, "Can repeat every "));
  return { tech: all.filter((text) => !FOR_CUSTOMER.test(text)), customer: all.filter((text) => FOR_CUSTOMER.test(text)) };
}

/** Dispatch is the program's wetting agent. */
export const needsWettingAgent = (mix) => mix.some(({ lawnDose }) => (lawnDose.conditions || []).some((text) => WETTING_AGENT.test(text)));

const NAMED = { "Weed spots": /weed|crabgrass|dollarweed|spurge|clover|chamberbitter|broadleaf/i, "Large patch": /large patch|brown patch/i, Caterpillars: /caterpillar|armyworm|webworm/i, "Dry spots": /dry spot|drought|localized dry/i };
const slugOf = (name) => name.toLowerCase().replace(/\W+/g, "_");
/** A photo read's own key for a problem ("weed_spots"), as the problem is called here. */
export const problemName = (key) => key && PROBLEMS.find(([name]) => slugOf(name).startsWith(key))?.[0];
/** The problems a photo's findings name ("Southern chinch bug activity"). One called as it is here is that one only. */
export const forFindings = (groups, names) => groups.filter(({ problem }) => {
  const test = NAMED[problem] || PROBLEMS.find(([name]) => name === problem)?.[1];
  return test && names.some((name) => (PROBLEMS.some(([own]) => own === name) ? name === problem : test.test(name)));
});
