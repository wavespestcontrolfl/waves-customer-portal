// A to Z by the name on the row: the order of every admin list of named things (owner 2026-12-30).
export const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""));
