// Tips from your tech — the picker's pure helpers, shared by the completion
// screen's picker (SchedulePage TechTipPicker) and the tech portal's Fast
// Complete sheet. The registry ships whole from
// GET /admin/dispatch/:serviceId/tech-tips and is searched on the client.

const TECH_TIP_SUB_CHARS = 96;

// No lookbehind: Safari before 16.4 fails to PARSE a lookbehind literal and
// the whole dispatch chunk would not load (see SaveCardConsent.jsx).
export function techTipSubtext(copy) {
  const text = String(copy || "");
  const first = (text.match(/^.*?[.!?](?=\s|$)/) || [text])[0] || "";
  return first.length > TECH_TIP_SUB_CHARS ? `${first.slice(0, TECH_TIP_SUB_CHARS - 1).trimEnd()}…` : first;
}

// `lastSent` values are YYYY-MM-DD calendar days (service_date). Never
// `new Date('YYYY-MM-DD')` — that is UTC midnight, the previous ET evening —
// so the day is formatted from its components with no zone in play.
export function techTipSentLabel(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ""));
  if (!m) return null;
  const at = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (Number.isNaN(at.getTime())) return null;
  // The list goes back to the first tip ever sent, so another year is named.
  const thisYear = new Date().toLocaleDateString("en-US", { year: "numeric", timeZone: "America/New_York" }) === m[1];
  return `sent ${at.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(thisYear ? {} : { year: "numeric" }), timeZone: "UTC" })}`;
}

// Label first, then the tech-vocabulary keywords, then the customer copy.
export function rankTechTips(tips, q) {
  const scored = [];
  for (const tip of tips) {
    const label = tip.label.toLowerCase();
    let score = 0;
    if (label.includes(q)) score = label.startsWith(q) ? 4 : 3;
    else if ((tip.keywords || []).some((k) => k.includes(q))) score = 2;
    else if (String(tip.copy || "").toLowerCase().includes(q)) score = 1;
    if (score) scored.push({ tip, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.tip.label.localeCompare(b.tip.label))
    .map((entry) => entry.tip);
}

// Tips the technician's own note calls for: a tip leads when one of its
// keywords (whole words; a multi-word keyword as a phrase) appears in the
// note. More matched keywords rank higher; ties keep library order. Only
// keywords count, never the customer copy, so "water" in the copy of every
// watering tip does not match a note that says "watered in".
export function tipsCalledForByNote(tips, note) {
  const text = ` ${String(note || "").toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  if (text.trim().length < 3) return [];
  const scored = [];
  for (const tip of tips) {
    const hits = (tip.keywords || []).filter((k) => {
      const key = String(k).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      return key.length >= 3 && text.includes(` ${key} `);
    }).length;
    if (hits) scored.push({ tip, hits });
  }
  return scored.sort((a, b) => b.hits - a.hits).map((entry) => entry.tip.id);
}


// Tips this customer has never had lead (owner 2026-12-24: no repeats until
// all were seen). Once sent (`lastSent`, id -> day), a tip waits behind the
// rest, the one sent longest ago first. Order is otherwise kept; nothing is hidden.
export function unsentTipsFirst(tips, lastSent) {
  if (!lastSent) return tips;
  const sent = tips.filter((tip) => lastSent[tip.id]);
  return [...tips.filter((tip) => !lastSent[tip.id]), ...sent.sort((a, b) => String(lastSent[a.id]).localeCompare(String(lastSent[b.id])))];
}

// The picker's groups with that order (owner 2026-10-09). A lawn visit keeps
// the server's order, which ranks by today's findings.
export function rotatedTipGroups(library) {
  const groups = library?.groups || [];
  if (library?.line === "lawn") return groups;
  return groups.map((group) => ({ ...group, tips: unsentTipsFirst(group.tips || [], library?.lastSent) }));
}

// Every id a pick may hold: the visit's list and `more`, the tips a search of
// the whole library reaches.
export function pickableTipIds(library) {
  return new Set([...(library?.groups || []).flatMap((group) => group.tips || []), ...(library?.more || [])].map((tip) => tip.id));
}

// What the picker matched its tips to (tips with facts,
// owner 2026-10-24): the yard facts the server knows, as one line, or null
// when it knows none.
export function techTipYardLine(yard) {
  if (!yard || typeof yard !== "object") return null;
  const parts = [
    typeof yard.grass === "string" && yard.grass ? yard.grass : null,
    yard.irrigationSystem === true ? "irrigation system" : yard.irrigationSystem === false ? "no irrigation system" : null,
    typeof yard.county === "string" && yard.county ? `${yard.county} County` : null,
  ].filter(Boolean);
  return parts.length ? `Matched to this yard: ${parts.join(" · ")}` : null;
}

// A tip's sources as its chip prints them ("UF/IFAS, SWFWMD"), each label
// once; empty without citations (a tip frozen before tips with facts).
export function techTipSourceLabels(tip) {
  return [...new Set((tip?.citations || []).map((citation) => citation?.label).filter(Boolean))].join(", ");
}

// The tips a sheet may start with, best first (owner 2026-12-24): this service's own before its line's group, then the rest in the picker's
// order, so a palm injection never opens on a tip for every tree (owner 2026-12-31). Within each, the interesting ones (`hook`) lead,
// then one with a blog post. A lawn visit ranks by today's findings, so there the server's order already places the interesting ones.
// Never one whose words claim work this visit may not have done (`namesWork`) or one covered by the customer's settings (`condition`).
// Ones this customer already had go last. A visit sold for one pest (`ownTipsOnly`, owner 2026-12-31) starts only with its service's own
// tips, so a cockroach treatment never opens on a spider tip or post. One that speaks of the roach bait (`needsBait`) waits until gel
// bait is on the visit (`gelBait`, owner 2026-12-31).
function tipsForService(library, { gelBait = false } = {}) {
  const groups = rotatedTipGroups(library);
  const fits = (tip) => !tip.namesWork && !tip.condition && (gelBait || !tip.needsBait);
  const tipsIn = (pick) => groups.filter(pick).flatMap((group) => group.tips || []).filter(fits);
  const hooksFirst = (tips) => (library?.line === 'lawn' ? tips : [...tips.filter((tip) => tip.hook), ...tips.filter((tip) => !tip.hook)]);
  const service = tipsIn((group) => group.id === 'for_service');
  const hasPost = (tip) => Boolean(library?.blogPosts?.[tip.id]);
  const isLine = (group) => group.id === library?.line;
  const own = [...service.filter(hasPost), ...service.filter((tip) => !hasPost(tip))];
  const rest = library?.ownTipsOnly ? [] : [...tipsIn(isLine), ...tipsIn((group) => group.id !== 'for_service' && !isLine(group))];
  // A general pest visit covers every pest, so its interesting tips lead from either list.
  const tips = library?.line === 'pest' ? hooksFirst([...own, ...rest]) : [...hooksFirst(own), ...hooksFirst(rest)];
  return unsentTipsFirst(tips, library?.lastSent);
}

/** The tip a sheet starts with, or ''. */
export const suggestedTipId = (library, visit) => tipsForService(library, visit)[0]?.id || '';

/**
 * The post that goes with the starting tip: its own, else the first one this service's tips link to. One this customer
 * already had waits until every other was sent; then the one sent longest ago comes back (owner 2026-12-29). Off a pest visit, the posts
 * are this service's own when it has any, so a mosquito visit never brings the spider post a porch light tip names (owner 2026-12-31).
 */
export function suggestedPost(library) {
  const service = (library?.groups || []).filter((group) => group.id === 'for_service').flatMap((group) => group.tips || []);
  const tips = tipsForService(library);
  const own = library?.line === 'pest' ? [] : tips.filter((tip) => service.includes(tip) && library?.blogPosts?.[tip.id]);
  const posts = (own.length ? own : tips).map(({ id }) => library?.blogPosts?.[id]).filter(Boolean);
  const sent = library?.lastSentPosts || {};
  return posts.sort((a, b) => String(sent[a.url] || '').localeCompare(String(sent[b.url] || '')))[0] || null;
}
