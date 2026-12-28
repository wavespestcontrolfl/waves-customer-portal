// admin-ui-standard: v1
// A chart asked for in the Waves AI bar, or pinned from it, as slides for SliderCard. Pure: no React, no fetches.
// The SQL and its title are written by AI, so every headline here is worked out from the rows that came back. A title is
// only ever a name; one that makes a claim of its own is not used.
import { TIMEZONE, etDateString, formatETDateOnly } from "../../lib/timezone";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "./chartPrimitives";
import { ENOUGH, day, row } from "./slide-parts";

const MAX_BARS = 12;
export const MAX_TABLE_ROWS = 50;
const NOTHING = "Nothing found";

// SQL NULL is not a zero.
const num = (v) => (typeof v === "boolean" || v == null || v === "" ? NaN : Number(v));
const known = (v) => Number.isFinite(v);

// ── Words ──
export function columnName(key) {
  const words = String(key).replace(/_/g, " ").trim().replace(/\bmrr\b/gi, "MRR").replace(/\bpct\b/gi, "percent").replace(/\bavg\b/gi, "average");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const TIMES = /(?:day|week|month|quarter|year)s?/.source;
const WINDOW = new RegExp(`[\\s,(-]*(?:\\b(?:in|for|during|over|since)\\s+)?(?:the\\s+)?\\b(?:last|past|this|since)\\b.*$|[\\s,(-]*\\b(?:over time|trend|year to date|ytd|mtd)\\b.*$|[\\s,(-]*\\b(?:in )?20\\d\\d\\)?$`, "i");
const BUCKET = new RegExp(`\\s+(?:by|per|each|every)\\s+${TIMES}$`, "i");
const CLAIM = /\d|[%$]|\b(?:doubl|tripl|increas|decreas|declin|peak|dropp|(?:grew|grown|growing|fell|fall|falling|drop|rose|rise|rising|record|best|worst|highest|lowest|up|down)\b|leads? (?:with|the)\b|(?:more|less) than\b)/i;

const withoutTime = (title) => title.replace(WINDOW, "").replace(BUCKET, "").trim();

// The chart's name: its title unless that claims something, else what its column is called.
export function chartName(title, key) {
  const name = String(title || "").trim();
  return !name || CLAIM.test(withoutTime(name)) ? columnName(key) : name;
}
// What is measured, without the "by month" and the "last 12 months" the chart itself shows.
const subject = (title, key) => withoutTime(chartName(title, key)) || columnName(key);

// The days a number covers, from the builder's explanation, when the title does not say. A line shows its own days.
const SPAN = new RegExp(`\\b(?:(?:last|past|previous|trailing)\\s+(?:\\d+\\s+|\\w+\\s+)?${TIMES}|this\\s+${TIMES}|since\\s+[^.,;]+|(?:year|month|quarter|week) to date|today|yesterday|all time)`, "i");
function spanOf({ title = "", explanation = "" }) {
  const span = WINDOW.test(title) ? null : SPAN.exec(explanation);
  return span ? [span[0].charAt(0).toUpperCase() + span[0].slice(1)] : [];
}
const withSpan = (slide, spec) => {
  const note = [...spanOf(spec), ...(slide.note ? [slide.note] : [])].join(" · ");
  return slide.line || !note ? slide : { ...slide, note };
};

// ── Numbers ──
const fixed = (n, digits) => Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: digits });
const cents = (n) => (Number.isInteger(n) || Math.abs(n) >= 1000 ? fixed(n, 0) : Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const FORMATS = {
  currency: (n) => `$${cents(n)}`,
  percent: (n) => `${fixed(n * 100, 1)}%`,
  count: (n) => fixed(n, 0),
  hours: (n) => `${fixed(n, 1)} hours`,
  rating: (n) => `${fixed(n, 1)} stars`,
  number: (n) => fixed(n, Math.abs(n) >= 1000 ? 0 : 2),
};
export function amountText(value, format) {
  const n = num(value);
  return known(n) ? `${n < 0 ? "−" : ""}${(FORMATS[format] || FORMATS.number)(n)}` : "—";
}
// The short form over a point of the line.
function shortText(n, format) {
  const size = [[1e6, "M"], [1e3, "k"]].find(([floor]) => Math.abs(n) >= (format === "currency" ? floor : floor * 10));
  if (format === "hours" || format === "rating") return amountText(n, "number");
  if (!size) return format === "currency" ? amountText(Math.round(n), format) : amountText(n, format);
  return `${n < 0 ? "−" : ""}${format === "currency" ? "$" : ""}${fixed(n / size[0], 1)}${size[1]}`;
}

// One format is given for all the number columns, so a count beside a dollar column would be read as dollars. A column on
// its own has the format it was given, whatever it is called.
const COUNTED = /(?:^|_)(?:count|visits|customers|leads|jobs|invoices|estimates|reviews|payments|services|callbacks|number|num|qty)$/;
const formatOf = (key, format, y) => (y.length > 1 && COUNTED.test(key) ? "count" : format);

// ── Time ──
const STAMP = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2}))?/;
// The Eastern calendar day of a value, or null. Midnight UTC is a plain date, not the evening before.
export function dayOf(value) {
  const match = typeof value === "string" ? STAMP.exec(value) : null;
  if (!match) return null;
  return !match[2] || match[2] === "00:00:00" ? match[1] : new Date(value).toLocaleDateString("en-CA", { timeZone: TIMEZONE });
}
const DAY = 86_400_000;
const at = (date) => Date.parse(`${date}T12:00:00Z`);
// How long one point is, from what the query says it grouped by, else from the title. Never from the gaps: a month with no
// rows is missing from them. When neither says, or the days do not fit it, each point is just its day.
const STARTS = { day: /./, week: /./, month: /-01$/, quarter: /-(?:01|04|07|10)-01$/, year: /-01-01$/ };
const BY_TIME = /\b(?:by|per|each|every)\s+(day|week|month|quarter|year)\b/i;
function unitOf(days, { sql = "", title = "" }, x) {
  const grouped = [...sql.matchAll(/date_trunc\(\s*'(\w+)'(?:(?!\bas\b|date_trunc)[\s\S])*?\bas\s+"?(\w+)"?/gi)].find(([, , alias]) => alias === x);
  const unit = (grouped || BY_TIME.exec(title))?.[1].toLowerCase();
  return STARTS[unit] && days.every((d) => STARTS[unit].test(d)) ? unit : "day";
}
const year = (d) => d.slice(0, 4);
const TIME_NAMES = {
  day: (d, long) => [`on ${day(d, long && { year: "numeric" })}`, day(d)],
  week: (d, long) => [`the week of ${day(d, long && { year: "numeric" })}`, day(d)],
  month: (d, long) => [`in ${formatETDateOnly(d, { month: "long", ...(long && { year: "numeric" }) })}`, formatETDateOnly(d, { month: long ? "short" : "narrow", ...(long && { year: "2-digit" }) })],
  quarter: (d) => [`in Q${Math.ceil(Number(d.slice(5, 7)) / 3)} ${year(d)}`, `Q${Math.ceil(Number(d.slice(5, 7)) / 3)} ’${d.slice(2, 4)}`],
  year: (d) => [`in ${year(d)}`, year(d)],
  given: (label) => ["", label], // a line over something that is not a date: its own words
};
const tapName = (when) => when.replace(/^(?:in|on|the) /, "").replace(/^w/, "W");
const LENGTHS = { day: 1, week: 7, month: 28, quarter: 89, year: 365 };
// Whether the last stretch is still running today.
function stillOpen(last, unit, today) {
  if (unit === "month") return last.slice(0, 7) === today.slice(0, 7);
  return last <= today && (at(today) - at(last)) / DAY < LENGTHS[unit];
}

// Rows in time order with their day, or null when the first column is not time.
function overTime(rows, x) {
  const dated = rows.map((r) => ({ r, date: dayOf(r[x]) }));
  const days = new Set(dated.map(({ date }) => date));
  if (rows.length < 2 || days.has(null) || days.size !== rows.length) return null;
  return dated.sort((a, b) => a.date.localeCompare(b.date));
}

// Months, quarters and years a query wrote out in its own way, with the day each starts on.
const WRITTEN = [
  ["month", /^(\d{4}-(?:0[1-9]|1[0-2]))$/, ([, month]) => `${month}-01`],
  ["quarter", /^(\d{4})[- ]?Q([1-4])$/i, ([, y, q]) => `${y}-${String(q * 3 - 2).padStart(2, "0")}-01`],
  ["year", /^(20\d\d)$/, ([, y]) => `${y}-01-01`],
];
// The points of a line and how long each is, or null when the rows are to be compared instead. A chart asked for as a
// line stays one, in the order its query gave, when its first column is not time.
function lineOf(rows, x, spec) {
  const dated = overTime(rows, x);
  if (dated) return { points: dated, unit: unitOf(dated.map(({ date }) => date), spec, x) };
  if (spec.chartType !== "line" || rows.length < 2) return null;
  const [unit, shape, start] = WRITTEN.find(([, form]) => rows.every((r) => form.test(r[x]))) || ["given"];
  const points = rows.map((r) => ({ r, date: shape ? start(shape.exec(r[x])) : labelOf(r[x]) }));
  if (new Set(points.map(({ date }) => date)).size !== points.length) return null;
  return { points: shape ? points.sort((a, b) => a.date.localeCompare(b.date)) : points, unit };
}

// ── Slides ──
function lineSay(points, name) {
  const top = Math.max(...points.map((p) => p.amount));
  const highs = points.filter((p) => p.amount === top);
  if (highs.length === points.length) return `${name} stayed at ${highs[0].value}`;
  if (highs.length > 2 || !highs[0].when) return `${name} peaked at ${highs[0].value}`;
  if (highs.at(-1) === points.at(-1)) return `${name} reached a high of ${highs[0].value} ${highs.at(-1).when}`;
  return `${name} peaked ${highs.map((p) => p.when).join(" and ").replace(/ and (?:in|on) /, " and ")} at ${highs[0].value}`;
}

function lineSlide(dated, unit, key, { name, format, today, soft }) {
  const long = year(dated[0].date) !== year(dated.at(-1).date) && (unit !== "month" || dated.length > 12);
  const kept = dated.filter(({ r }) => known(num(r[key])));
  const unfinished = kept.length > 1 && kept.at(-1) === dated.at(-1) && stillOpen(kept.at(-1).date, unit, today);
  const line = kept.map(({ r, date }, i) => {
    const [when, label] = TIME_NAMES[unit](date, long);
    const soFar = unfinished && i === kept.length - 1 ? " so far" : "";
    const amount = num(r[key]);
    return {
      key: date, when: `${when}${soFar}`, name: `${tapName(when) || label}${soFar}`, label, amount, value: amountText(amount, format), text: shortText(amount, format),
      ...(soft && { soft: known(num(r[soft])) ? num(r[soft]) : null, sub: `${columnName(soft)}: ${amountText(r[soft], format)}` }),
    };
  });
  const missing = dated.length - kept.length;
  return {
    name, say: lineSay(line, name), line, unfinished,
    ...(soft && { legend: [[columnName(key), CHART_BAR], [columnName(soft), CHART_BAR_SOFT]] }),
    ...(missing > 0 && { note: `${missing} ${unit}${missing === 1 ? " has" : "s have"} no number` }),
  };
}

const labelOf = (value) => {
  if (value == null || value === "") return "Not recorded";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const date = dayOf(value);
  if (date) return day(date, { year: "numeric" });
  return /^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(value) && /[a-z]/.test(value) ? columnName(value) : String(value);
};

// Who leads, one or two level, when there is enough behind it to say so.
function leadersOf(all, { format, more }) {
  const amounts = all.map((r) => r.amount).filter(known);
  const top = Math.max(...amounts);
  const leaders = all.filter((r) => r.amount === top);
  const few = format === "count" && amounts.reduce((sum, n) => sum + n, 0) < ENOUGH;
  return more || few || top <= 0 || amounts.length < 2 || leaders.length > 2 ? [] : leaders;
}
function rowsSay([first, second], name) {
  if (!first) return name;
  return second ? `${first.label} and ${second.label} tie at ${first.value}` : `${first.label} leads with ${first.value}`;
}

function rowsSlide(rows, x, key, { name, format, more }) {
  const all = rows.map((r, i) => ({ key: i, label: labelOf(r[x]), amount: num(r[key]), value: amountText(r[key], format) }));
  const leaders = leadersOf(all, { format, more });
  const color = (r) => (r.amount < 0 ? CHART_ALERT : leaders.includes(r) ? CHART_BAR : CHART_BAR_SOFT);
  const size = ({ amount }) => (known(amount) ? amount : -Number.MAX_VALUE);
  const shown = all.length > MAX_BARS ? [...all].sort((a, b) => size(b) - size(a)).slice(0, MAX_BARS) : all;
  return {
    name, say: rowsSay(leaders, name),
    rows: shown.map((r) => row(r.key, r.label, known(r.amount) ? Math.abs(r.amount) : 0, color(r), r.value)),
    ...(all.length > MAX_BARS && { note: `Top ${MAX_BARS} of ${more ? `more than ${all.length}` : all.length}` }),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}$/i;
function tableSlide(rows, fields, y, { name, format, more }) {
  const readable = fields.filter((key) => !rows.every((r) => r[key] == null || UUID.test(r[key])));
  const columns = readable.length ? readable : fields;
  const cell = (r, key) => {
    if (r[key] == null || r[key] === "") return "—";
    if (y.includes(key) && known(num(r[key]))) return amountText(r[key], formatOf(key, format, y));
    return typeof r[key] === "number" ? amountText(r[key], "number") : labelOf(r[key]);
  };
  const cut = rows.length > MAX_TABLE_ROWS;
  return {
    name, say: name,
    table: { columns: columns.map(columnName), rows: rows.slice(0, MAX_TABLE_ROWS).map((r) => columns.map((key) => cell(r, key))) },
    ...(cut && { note: `First ${MAX_TABLE_ROWS} of ${more ? `more than ${rows.length}` : rows.length}` }),
  };
}

function seriesSlides(rows, x, y, nameOf, { spec, format, more, today }) {
  const single = y.length === 1;
  const options = (key, name) => ({ name, format: formatOf(key, format, y), more, today });
  const line = lineOf(rows, x, spec);
  if (!line) return y.map((key) => rowsSlide(rows, x, key, options(key, single ? nameOf(key) : columnName(key))));
  const { points: dated, unit } = line;
  // Two of the same kind share a chart; anything else gets a tab each.
  const pair = y.length === 2 && formatOf(y[0], format, y) === formatOf(y[1], format, y) && dated.every(({ r }) => known(num(r[y[0]])));
  if (pair) return [lineSlide(dated, unit, y[0], { ...options(y[0], columnName(y[0])), soft: y[1] })];
  return y.map((key) => {
    const name = single ? nameOf(key, true) : columnName(key);
    const points = dated.filter(({ r }) => known(num(r[key]))).length;
    return points > 1 ? lineSlide(dated, unit, key, options(key, name)) : rowsSlide(rows, x, key, options(key, name));
  });
}

// The columns to draw: the spec's, where they came back, else the first two.
function columnsOf(spec, cols) {
  const x = cols.includes(spec.x) ? spec.x : cols[0];
  const asked = (Array.isArray(spec.y) ? spec.y : []).filter((key) => cols.includes(key));
  return { x, y: asked.length ? asked : [cols.find((key) => key !== x) ?? x] };
}

/**
 * The slides of one chart. `spec` is { chartType, title, x, y, yFormat }; `rows` and `fields` are what its query returned
 * just now, and `more` says there were rows it did not send.
 */
export function chartSlides({ spec: given, rows, fields, more = false }, today = etDateString()) {
  const spec = given || {};
  const { chartType, title, yFormat: format = "number" } = spec;
  if (!rows?.length) return [{ name: String(title || NOTHING), say: NOTHING }];
  const cols = fields?.length ? fields : Object.keys(rows[0]);
  const { x, y } = columnsOf(spec, cols);
  const name = chartName(title, y[0]);
  if (chartType === "table") return [withSpan(tableSlide(rows, cols, y, { name, format, more }), spec)];
  if (!rows.some((r) => y.some((key) => known(num(r[key]))))) return [{ name, say: NOTHING }];
  if (chartType === "kpi" || cols.length === 1) return [withSpan({ name, say: `${name}: ${amountText(rows[0][y[0]], format)}` }, spec)];
  return seriesSlides(rows, x, y, (key, bare) => (bare ? subject : chartName)(title, key), { spec, format, more, today }).map((slide) => withSpan(slide, spec));
}

// Whether a chart's headline already says what is measured, so its name need not stand over it.
export const saysItsName = ([slide, ...others], title) => others.length === 0 && slide.say.toLowerCase().includes((withoutTime(title) || title).toLowerCase());
