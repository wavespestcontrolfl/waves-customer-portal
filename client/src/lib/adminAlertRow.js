// How an admin alert row reads and where it opens: one home for the bell and the Alerts page Feed.

// ops_digest legacy prefix (pre admin-alerts-brevity scope, 2026-09-28): a
// row written before that scope still carries ACT:/FIX:/FIRST:/FYI:/OK:/
// [Review] on its title. A new row never does — the same grammar rides in
// metadata.kind instead (digestKindChip below), so this is display-only
// cleanup for old rows, never something a new row needs stripped.
const LEGACY_DIGEST_PREFIX = /^(ACT:|FIX:|FIRST:|FYI:|OK:|\[Review\])\s*/i;
export function displayTitle(n) {
  return n && n.category === 'ops_digest' && n.title ? n.title.replace(LEGACY_DIGEST_PREFIX, '') : (n && n.title) || '';
}

export function parsedMetadata(n) {
  if (!n) return null;
  if (n.metadata && typeof n.metadata === 'object') return n.metadata;
  if (typeof n.metadata === 'string') {
    try { return JSON.parse(n.metadata); } catch { return null; }
  }
  return null;
}

// The server names a row's Area (`areaChip`, one of the nine Areas) only on the admin list, which it ranks.
// One small neutral chip, so it never competes with the Needs you / Broken chip beside it.
export function areaChipLabel(n) {
  return n && typeof n.areaChip === 'string' && n.areaChip ? n.areaChip : null;
}

// An ops_digest row whose link is the shared Activity feed gets `&focus=<id>`
// appended on click, so AgentActivityTab can expand and scroll straight to
// this row's item instead of landing on the top of a long feed.
export const ACTIVITY_FEED_LINK_RE = /^\/admin\/agents\?tab=activity\b/;
export function linkFor(n) {
  const link = n && n.link;
  if (!link) return link;
  // Older daily bells still point at the day board.
  if (n.category === 'billing' && parsedMetadata(n)?.subject?.id === 'forgotten-money-daily') {
    return '/admin/dispatch?tab=schedule&view=follow-ups';
  }
  if (n.category === 'ops_digest' && ACTIVITY_FEED_LINK_RE.test(link)) {
    return `${link}${link.includes('?') ? '&' : '?'}focus=${encodeURIComponent(n.id)}`;
  }
  return link;
}

// The area shows once, on the meta line: a title written as "<Area> — <rest>" drops that prefix.
export function titleWithoutArea(title, area) {
  const prefix = area ? `${area} \u2014 ` : '';
  if (!prefix || !title.startsWith(prefix)) return title;
  const rest = title.slice(prefix.length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

// The customer an admin row is about (the server reads it from the record behind the alert).
// Shown under the title unless the title already carries the whole name.
export function customerNameFor(n, type) {
  const name = type === 'admin' && typeof n?.customer?.name === 'string' ? n.customer.name.trim() : '';
  if (!name) return null;
  return String(n.title || '').toLowerCase().includes(name.toLowerCase()) ? null : name;
}
