// admin-ui-standard: v1
// What the SEO Dashboard says about each tracked keyword. A rank check reads
// Google's first results page only, so a keyword with no position is one that
// was checked and is not on page one.

export function categoryLabel(key) {
  return String(key || "")
    .split("_")
    .map((word) => (word === "and" ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

// What changed since the check before, in the order it needs a look: `weight`
// puts the biggest loss or gain first inside its group.
const MOVED = {
  lost: (r) => ({ group: 0, weight: r.previousPosition, change: `Was #${r.previousPosition}`, tone: "text-alert-fg" }),
  declining: (r) => ({ group: 1, weight: r.delta, change: `Down ${Math.abs(r.delta)}`, tone: "text-alert-fg" }),
  new: (r) => ({ group: 2, weight: r.currentPosition, change: "New", tone: "text-green-700" }),
  improving: (r) => ({ group: 3, weight: -r.delta, change: `Up ${r.delta}`, tone: "text-green-700" }),
};

// A keyword that did not move sits by where it stands: page one, map pack only,
// off page one, then never checked.
function unmoved(r) {
  if (r.currentPosition) return { group: 4 };
  if (r.mapPackPosition) return { group: 5 };
  return { group: r.movement === "unchecked" ? 7 : 6 };
}

// Most keywords name their town already; the town is a fact only when they do not.
function townFact(keyword, city) {
  return city && !keyword.toLowerCase().includes(city.toLowerCase()) ? city : "";
}

function standing(r) {
  if (r.currentPosition) return `#${r.currentPosition}`;
  return r.movement === "unchecked" ? "Not checked" : "Not on page one";
}

function rankingRow(r) {
  const city = r.primary_city || "";
  return {
    weight: 0,
    ...(MOVED[r.movement] || unmoved)(r),
    key: r.id || `${r.keyword}|${city}`,
    keyword: r.keyword,
    city: townFact(r.keyword, city),
    position: r.currentPosition || null,
    standing: standing(r),
    mapPack: r.mapPackPosition || null,
    aiCited: Boolean(r.aiOverviewCited),
    text: `${r.keyword} ${city} ${categoryLabel(r.service_category)}`.toLowerCase(),
  };
}

const LAST = Number.MAX_SAFE_INTEGER;

function byAttention(a, b) {
  return a.group - b.group
    || a.weight - b.weight
    || (a.position || LAST) - (b.position || LAST)
    || (a.mapPack || LAST) - (b.mapPack || LAST)
    || a.keyword.localeCompare(b.keyword);
}

export function rankingRows(rankings) {
  return (rankings || []).map(rankingRow).sort(byAttention);
}

// Every word typed must appear in the keyword, its city or its service, so
// "lawn sarasota" narrows the way the city and service buttons did together.
export function searchRows(rows, query) {
  const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return rows;
  return rows.filter((row) => terms.every((term) => row.text.includes(term)));
}

const latestDate = (latest, r) => (r.checkedOn && r.checkedOn > latest ? r.checkedOn : latest);

// What the rankings chart and the figures over the list read. The chart counts
// checked keywords only: one that was not checked was not looked for, so it is
// not "not found".
export function rankingTotals(rankings, summary) {
  const list = rankings || [];
  const { total = 0, checked = 0, inMapPack = 0, improving = 0, declining = 0 } = summary || {};
  return {
    positions: list.filter((r) => r.checkedOn).map((r) => r.currentPosition),
    up: improving,
    down: declining,
    mapPack: inMapPack,
    notChecked: Math.max(0, total - checked),
    checkedOn: list.reduce(latestDate, ""),
  };
}

const isWaves = (domain) => String(domain).includes("wavespestcontrol");

// The searches whose AI answer names someone else. Known only where the
// answer's sources were read.
export function leftOutRows(ai) {
  return (ai?.quickWins || []).map((r) => ({
    key: `${r.keyword}|${r.city || ""}`,
    keyword: r.keyword,
    city: townFact(r.keyword, r.city),
    named: (r.sources || []).find((s) => s && s.cited !== false && !isWaves(s.domain))?.domain || "",
  }));
}
