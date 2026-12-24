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

// The split of tracked keywords and the figures under it.
export function rankingTotals(rankings, summary) {
  const list = rankings || [];
  const { total = 0, checked = 0, onPageOne = 0, inMapPack = 0, improving = 0, declining = 0 } = summary || {};
  return {
    total,
    onPageOne,
    notOnPageOne: Math.max(0, checked - onPageOne),
    notChecked: Math.max(0, total - checked),
    topThree: list.filter((r) => r.currentPosition >= 1 && r.currentPosition <= 3).length,
    mapPack: inMapPack,
    aiOverview: list.filter((r) => r.serpFeatures?.ai_overview === true).length,
    up: improving,
    down: declining,
    checkedOn: list.reduce(latestDate, ""),
  };
}

const isWaves = (domain) => String(domain).includes("wavespestcontrol");

// Who Google's AI Overview cites, known only for searches whose sources were read.
export function aiSources(ai) {
  const { withSources = 0, wavesCited = 0, citationCounts = {}, quickWins = [] } = ai || {};
  const sites = Object.entries(citationCounts)
    .filter(([domain]) => !isWaves(domain))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([label, amount]) => ({ label, amount, value: amount }));
  const missing = quickWins.map((r) => ({
    key: `${r.keyword}|${r.city || ""}`,
    keyword: r.keyword,
    city: townFact(r.keyword, r.city),
    cited: (r.sources || []).find((s) => s && s.cited !== false && !isWaves(s.domain))?.domain || "",
  }));
  return { read: withSources, wavesCited, othersOnly: Math.max(0, withSources - wavesCited), sites, missing };
}
