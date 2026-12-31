// admin-ui-standard: v1
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { getAdminUser } from "../../lib/adminAuth";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Input,
  SearchInput,
  Switch,
  Tab,
  TabList,
  Table,
  Tabs,
  TBody,
  TD,
  Textarea,
  TH,
  THead,
  TR,
} from "../ui";
import { matchesAllCatalogTokens, tokenizeCatalogText } from "../../lib/catalog-search";
import { formatETDateTime } from "../../lib/timezone";
import { cn } from "../ui/cn";
import PricingRow from "./PricingRow";
import { fieldLabel, isPercent, isShown, labelsIn, listText, percentProblem, settingFacts, settingTitle, sharedColumns, sizeKey, sizeLabel, toStored, toTyped, unitOf, valueText } from "./pricingWords";
import { requestReason } from "../../lib/requestReason";

const canEditPricing = () => getAdminUser()?.role === "admin";
const API_BASE = import.meta.env.VITE_API_URL || "/api";

const af = (p, o = {}) =>
  fetch(`${API_BASE}${p}`, {
    ...o,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...o.headers,
    },
  }).then(async (r) => {
    // A 401/403/500 JSON body is not data — throw so a technician's 403 on
    // save is reported instead of reading as success (same as PricingLogicPage).
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(requestReason(body.error, r.status, o.method)), { status: r.status });
    return body;
  });

// The Prices list, in order; `global` holds the settings every service shares.
// A category with no row here (zone, system) feeds no price, so it stays off the page.
const SERVICES = [
  { key: "pest", label: "Pest" },
  { key: "lawn", label: "Lawn" },
  { key: "tree_shrub", label: "Trees & shrubs" },
  { key: "palm", label: "Palms" },
  { key: "mosquito", label: "Mosquito" },
  { key: "termite", label: "Termite" },
  { key: "rodent", label: "Rodent" },
  { key: "one_time", label: "One-time" },
  { key: "waveguard", label: "WaveGuard" },
  { key: "global", label: "Labor & fees" },
];
const SERVICE_LABELS = Object.fromEntries(SERVICES.map(({ key, label }) => [key, label]));

// The estimate audit links here with the service key of a quote line. Each key
// opens the service that holds its settings; a key not listed (commercial work,
// a one-off name) opens the whole list instead of somebody else's prices.
const SERVICE_OF_QUOTE_LINE = {
  pest_control: "pest", pest_initial_roach: "pest", lawn_care: "lawn", palm_injection: "palm",
  termite_bait: "termite", termite_bait_installation: "termite", waveguard_membership: "waveguard",
  rodent_bait: "rodent", rodent_bait_setup: "rodent", rodent_trapping: "rodent", rodent_sanitation: "rodent", rodent_dead_animal_removal: "rodent",
  one_time_pest: "one_time", one_time_lawn: "one_time", one_time_mosquito: "one_time", area_addon: "one_time",
  bora_care: "one_time", pre_slab_termidor: "one_time", pre_slab_termiticide: "one_time", trenching: "one_time",
  exclusion: "one_time", flea: "one_time",
};
const serviceFromParam = (param) => SERVICE_LABELS[param] ? param : SERVICE_OF_QUOTE_LINE[param] || null;

// Search reads "Pre-Slab", "pre_slab" and "preSlab" as the same words, and
// "$1,295" as 1295. Every typed word has to match.
const splitWords = (text) => String(text).replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
const matchesSearch = (text, query) => matchesAllCatalogTokens(tokenizeCatalogText(text), tokenizeCatalogText(splitWords(query.replace(/[$,]/g, ""))));

// The rows of the three price lists. `category` is the service that shows a row, and `text`
// is what search reads in it: a share such as 0.15 also as "15%".
const rowText = (...words) => {
  const text = words.join(" ");
  return [text, ...(text.match(/\b0\.\d+/g) || []).map((share) => `${Number((share * 100).toFixed(2))}%`)].join(" ");
};
const LAWN_NAMES = { st_augustine: "St. Augustine", bermuda: "Bermuda", zoysia: "Zoysia", bahia: "Bahia" };
const LAWN_TIERS = [["standard", 6], ["enhanced", 9], ["premium", 12]]; // tier, visits a year
// "9 times a year" names the 9-visit lawn price: a lawn price row matches by having that price, never
// by a price that starts with 9. Rows with no price table (settings, also the lawn ones, and discount
// rules) and dollar searches ("$9") read the words as before.
const VISITS = /(?<![$\d.])\b(6|9|12)\s+(?:times|visits|applications)\b/i;
const inSearch = (row, query) => {
  const visits = row.prices && query.match(VISITS);
  if (!visits) return matchesSearch(row.text, query);
  const [tier] = LAWN_TIERS.find(([, times]) => times === Number(visits[1]));
  return row.prices[tier] != null && matchesSearch(row.text, query.replace(VISITS, (phrase, count) => phrase.slice(count.length)));
};
const settingRows = (data) => (data.configs || []).filter((config) => SERVICE_LABELS[config.category]).map((config) => ({
  ...config, name: settingTitle(config), id: config.config_key, text: rowText(settingTitle(config), config.name, config.config_key, config.description, SERVICE_LABELS[config.category], JSON.stringify(config.data), ...labelsIn(config.config_key, config.data)),
}));
const lawnRows = (data) => Object.entries(data.tracks || {}).flatMap(([track, cells]) => [...new Set(cells.map((cell) => cell.sqft_bracket))].sort((a, b) => a - b).map((sqft) => {
  const prices = Object.fromEntries(cells.filter((cell) => cell.sqft_bracket === sqft).map((cell) => [cell.tier, cell.monthly_price]));
  return { id: `${track} ${sqft}`, category: "lawn", track, sqft, prices, text: `Monthly lawn prices brackets table ${LAWN_NAMES[track] || track} ${sqft} sq ft square feet times visits a year applications per year ${JSON.stringify(prices)}` };
}));
const ruleRows = (data) => (data.rules || []).map((rule) => ({
  ...rule, id: `rule ${rule.service_key}`, category: "waveguard",
  text: rowText("WaveGuard service discount rules counts toward tier qualifier max discount no percent discount exclude flat credit min tier discounts by service", ruleName(rule.service_key), ruleFacts(rule), rule.service_key, rule.max_discount_pct, rule.flat_credit, rule.flat_credit_min_tier, rule.notes),
}));

const formatDate = (value, includeSeconds = false) => value ? formatETDateTime(value, {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  second: includeSeconds ? "2-digit" : undefined,
}) : "—";
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
// A typed month and day ("dec 1", "Dec 1, 2026") is a date: it must be the Eastern day the page
// shows, so "dec 1" is not Dec 10 to 19. The other words match as before.
const typedDate = (query) => [...query.matchAll(/\b([a-z]{3,9})\.?\s+(\d{1,2})\b(?:,?\s+(\d{4})\b)?/gi)]
  .map((found) => ({ text: found[0], month: MONTHS.findIndex((name) => name.startsWith(found[1].toLowerCase())), day: Number(found[2]), year: found[3] }))
  .find((date) => date.month >= 0);
const onDay = (shown, { month, day, year }) => {
  const [, shownMonth, shownDay, shownYear] = shown.match(/^([A-Za-z]{3}) (\d{1,2}), (\d{4})/) || [];
  return Boolean(shownMonth) && MONTHS[month].startsWith(shownMonth.toLowerCase()) && Number(shownDay) === day && (!year || shownYear === year);
};
// Search reads a history entry as the page shows it, with its Eastern date.
const inHistory = (entry, query) => {
  const shown = formatDate(entry.changed_at, true);
  const date = typedDate(query);
  if (date && !onDay(shown, date)) return false;
  const names = [entry.config_key && historyName(entry.config_key), changedBy(entry.changed_by)];
  return matchesSearch(JSON.stringify({ ...entry, names, changed_at: shown }), date ? query.replace(date.text, " ") : query);
};

const formatValue = (value) => {
  if (value == null) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
};

// The database sends money as text.
const numberOrNull = (value) => value == null ? null : Number(value);

const prettyJson = (value) => {
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
};

// What a field means when the row's meaning changed under it (owner 2026-11-26, "only new estimtes"): the one-time pest floor and
// multiple price only quotes made before 11-26 and bedroom-priced (apartment/condo) quotes; new house quotes use fixed constants in
// the code, not these fields. The one-time lawn multiple and its treatment multipliers are the same since the one-price lawn rule
// (owner 2026-11-26): they price only quotes made before it.
const FIELD_HELP = {
  "onetime_pest.floor": "Applies to quotes made before 11-26 and to apartment/condo (bedroom-priced) quotes. New house quotes use a fixed $199 / 1.8x / 10% minimum. A customer already on a plan pays at least $149 instead, on quotes made from 12-28.",
  "onetime_mosquito.floor": "A customer already on a plan pays at least $149 instead, on quotes made from 12-28.",
  "onetime_pest.multiplier": "Applies to quotes made before 11-26 and to apartment/condo (bedroom-priced) quotes. New house quotes use a fixed $199 / 1.8x / 10% minimum.",
  "onetime_lawn.recurringPerAppMultiplier": "Applies to quotes made before the one-price lawn rule, as do the treatment multipliers below. New quotes use a fixed 1.8x of the St. Augustine price, plus 20% for insect or fungus work.",
};
// The lawn tables that price only quotes made before the date shown: a newer quote for these grasses reads the St. Augustine table.
const LAWN_TABLES_FOR_OLD_QUOTES = { bermuda: "11-26", zoysia: "11-26", bahia: "12-30" };
const fieldHelp = (configKey, field) => FIELD_HELP[`${configKey}.${field}`] || "";

// Main coloured a changelog category by what it means: bug red, leak amber,
// everything else plain ink.
const CATEGORY_TONES = { bug: "alert", leak: "warn" };

function ChangelogTab({ query }) {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState(null);
  const [loadError, setLoadError] = useState("");

  const loadEntries = useCallback(() => {
    setLoading(true);
    const qs = "?limit=all";
    af(`/admin/pricing-config/changelog${qs}`)
      .then((data) => { setEntries(data.entries || []); setLoadError(""); })
      .catch((error) => { setEntries([]); setLoadError(error.message); })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { loadEntries(); }, [loadEntries]);

  const found = entries.filter((entry) => inHistory(entry, query));
  return (
    <Card>
      <CardHeader><CardTitle className="text-16">Rule changes</CardTitle></CardHeader>
      <CardBody>
        {loading ? <ActionFeedback>Loading rule changes...</ActionFeedback> : loadError ? <ActionFeedback error onRetry={loadEntries}>Could not load rule changes: {loadError}</ActionFeedback> : found.length === 0 ? (
          <p className="py-8 text-center text-ink-secondary">{entries.length === 0 ? "No rule changes yet." : "No rule changes match."}</p>
        ) : (
          <ul className="m-0 list-none divide-y divide-zinc-200 p-0" aria-label="Rule changes">{found.map((entry) => {
            const open = expandedId === entry.id;
            const Chevron = open ? ChevronDown : ChevronRight;
            return <li key={entry.id}>
              <button type="button" aria-expanded={open} onClick={() => setExpandedId(open ? null : entry.id)} className="flex min-h-12 w-full items-start justify-between gap-3 py-3 text-left u-focus-ring">
                <span className="min-w-0"><span className="block font-medium text-zinc-900">{entry.summary}</span><span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-ink-secondary u-nums"><span>{formatDate(entry.changed_at)}</span><span>{changedBy(entry.changed_by)}</span>{CATEGORY_TONES[entry.category] && <Badge tone={CATEGORY_TONES[entry.category]}>{entry.category}</Badge>}</span></span>
                <Chevron size={17} className="mt-0.5 shrink-0 text-ink-secondary" aria-hidden />
              </button>
              {open && <div className="space-y-4 pb-4">
                <div><div className="font-medium text-zinc-900">Rationale</div><p className="mt-1 text-ui-body text-zinc-700">{entry.rationale || "—"}</p></div>
                {Array.isArray(entry.affected_services) && entry.affected_services.length > 0 && <div><div className="font-medium text-zinc-900">Affected services</div><p className="mt-1 text-ui-body text-zinc-700">{entry.affected_services.join(", ")}</p></div>}
                {(entry.before_value != null || entry.after_value != null) && <div className="grid gap-3 md:grid-cols-2"><JsonBlock title="Before" value={entry.before_value} /><JsonBlock title="After" value={entry.after_value} /></div>}
              </div>}
            </li>;
          })}</ul>
        )}
      </CardBody>
    </Card>
  );
}

function JsonBlock({ title, value }) {
  return <div><div className="mb-1 font-medium text-zinc-900">{title}</div><pre className="max-h-48 overflow-auto rounded-md border-hairline border-zinc-200 bg-white p-3 text-ui-body text-zinc-700 u-nums">{value == null ? "—" : prettyJson(value)}</pre></div>;
}

// The number shown is the number typed, with its unit. A percent is stored as a share: 20 is saved as 0.2.
function EditCell({ value, unit, disabled, locked, onSave }) {
  const [draft, setDraft] = useState(null); // the typed text, or null while closed
  const [problem, setProblem] = useState("");
  const problemId = useId();
  useEffect(() => { if (locked) setDraft(null); }, [locked]); // prices can change while locked
  const type = typeof value === "number" ? "number" : "text";
  const percent = type === "number" && isPercent(unit);
  const open = () => { setProblem(""); setDraft(String(type === "number" ? toTyped(value, unit) : value)); };
  const finish = () => {
    const typed = type === "number" ? Number(draft) : draft;
    // A blank box is no edit, never a zero. A typed 0 is an edit.
    const edited = draft.trim() !== "" && !Number.isNaN(typed) && typed !== (type === "number" ? toTyped(value, unit) : value);
    const wrong = edited && percent ? percentProblem(typed, value) : "";
    setProblem(wrong);
    if (wrong) return; // the box stays open, with what to type
    setDraft(null);
    if (edited) onSave(type === "number" ? toStored(typed, unit) : typed);
  };
  if (draft !== null) return <span className="inline-flex flex-col items-end"><span className="inline-flex items-center gap-1"><Input autoFocus aria-invalid={Boolean(problem)} aria-describedby={problem ? problemId : undefined} type={type} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={finish} onKeyDown={(event) => { if (event.key === "Enter") finish(); if (event.key === "Escape") setDraft(null); }} className="w-20 text-right u-nums" />{percent && <span aria-hidden>%</span>}</span>{problem && <span id={problemId} role="alert" className="text-14 text-alert-fg">{problem}</span>}</span>;
  return <button type="button" disabled={disabled} aria-busy={locked} onClick={open} className="min-h-11 min-w-11 rounded-sm px-2 text-right text-ui-body text-zinc-900 u-focus-ring u-nums enabled:hover:bg-zinc-100 disabled:cursor-default aria-busy:opacity-50" title={canEditPricing() ? "Click to edit" : "Read-only. Pricing edits are admin-only"}>{type === "number" ? valueText(value, unit) : value}</button>;
}

// One stored value: a switch for yes or no, a box for a number or a word, a dash
// where nothing is stored. `locked` while prices are being read or saved.
function ValueCell({ value: stored, label, unit, locked, onSave }) {
  const [sending, setSending] = useState(null);
  const value = sending ?? stored;
  if (value == null || typeof value === "object") return formatValue(value);
  const disabled = locked || !canEditPricing();
  const save = async (next) => { setSending(next); await onSave(next); setSending(null); };
  return typeof value === "boolean"
    ? <Switch checked={value} disabled={disabled} aria-label={label} onChange={save} className="justify-self-end" />
    : <EditCell value={value} unit={unit} disabled={disabled} locked={locked} onSave={save} />;
}

const plainRow = "flex min-h-[48px] items-center justify-between gap-3 border-t border-zinc-200 px-4";
const BlockTitle = ({ children }) => <h3 className="m-0 border-t border-zinc-200 px-4 pb-1 pt-4 text-14 font-semibold text-[var(--waves-navy)]">{children}</h3>;

// Rows that share one or two numbers, lined up in columns at every width.
function PriceTable({ corner, rows, columns, label, path, cell }) {
  return <div className="border-t border-zinc-200 px-4"><Table className="[&_td]:!px-0 [&_th]:!px-0 [&_td]:!py-0.5 [&_td]:!align-middle"><THead><TR><TH>{corner}</TH>{columns.map((column) => <TH key={column} align="right">{label(column)}</TH>)}</TR></THead><TBody>{rows.map(([name, row, key]) => <TR key={key}><TD>{name}</TD>{columns.map((column) => <TD key={column} align="right">{cell([...path, key, column], row[column], `${label(column)}, ${name}`)}</TD>)}</TR>)}</TBody></Table></div>;
}

// Prices by size read as one range and its price. A list with more than one number per size, or
// with no size, is a table. The size limits themselves are changed in "Edit as text".
function SettingList({ config, list, path, cell }) {
  if (list.length === 0) return <p className={plainRow}>Empty</p>;
  if (typeof list[0] !== "object" || Array.isArray(list[0])) return <p className={cn(plainRow, "text-ink-secondary")}>{listText(list)}</p>;
  const size = sizeKey(list);
  const columns = [...new Set(list.flatMap(Object.keys))].filter((column) => column !== size && isShown(column));
  const range = (index) => sizeLabel(config.config_key, list, index, size);
  if (size && columns.length === 1) return list.map((row, index) => <div key={index} className={plainRow}><span>{range(index)}</span>{cell([...path, index, columns[0]], row[columns[0]], range(index))}</div>);
  const label = (column) => fieldLabel(config.config_key, [...path, column]);
  if (size && columns.length === 2) return <PriceTable corner="Size" rows={list.map((row, index) => [range(index), row, index])} columns={columns} label={label} path={path} cell={cell} />;
  return <div className="border-t border-zinc-200 px-3 md:px-4"><Table layout="records" className="[&_td]:!py-1 [&_td]:items-center [&_td]:!align-middle"><THead><TR>{size && <TH>Size</TH>}{columns.map((column) => <TH key={column}>{label(column)}</TH>)}</TR></THead><TBody>{list.map((row, index) => <TR key={index}>{size && <TD data-label="Size">{range(index)}</TD>}{columns.map((column) => <TD key={column} data-label={label(column)}>{cell([...path, index, column], row[column], `${label(column)}, ${size ? range(index) : `row ${index + 1}`}`)}</TD>)}</TR>)}</TBody></Table></div>;
}

// Lists come before the groups. A group that holds only groups lends them its name, so each block has one title.
function SettingValues({ config, value, path = [], cell, within = "" }) {
  const shown = Object.entries(value).filter(([key]) => isShown(key));
  const isGroup = ([, inner]) => typeof inner === "object" && inner !== null;
  const columns = shown.every(isGroup) && !shown.some(([, inner]) => Array.isArray(inner)) && sharedColumns(shown.map(([, inner]) => inner));
  if (columns) return <PriceTable rows={shown.map(([key, inner]) => [fieldLabel(config.config_key, [...path, key]), inner, key])} columns={columns} label={(column) => fieldLabel(config.config_key, [...path, column]).replace(", sq ft", "")} path={path} cell={cell} />;
  return <>
    {shown.filter((entry) => !isGroup(entry)).map(([key, inner]) => {
      const at = [...path, key];
      const label = fieldLabel(config.config_key, at);
      const help = !path.length && fieldHelp(config.config_key, key);
      return <div key={key} className={plainRow}><span className="min-w-0 py-1">{label}{help && <span className="mt-0.5 block text-ink-tertiary">{help}</span>}</span>{cell(at, inner, label)}</div>;
    })}
    {shown.filter(isGroup).sort(([, a], [, b]) => Array.isArray(b) - Array.isArray(a)).map(([key, inner]) => {
      const at = [...path, key];
      const title = [within, fieldLabel(config.config_key, at)].filter(Boolean).join(": ");
      const groupsOnly = !Array.isArray(inner) && Object.entries(inner).every(isGroup);
      if (groupsOnly) return <SettingValues key={key} config={config} value={inner} path={at} cell={cell} within={title} />;
      return <div key={key}><BlockTitle>{title}</BlockTitle>{Array.isArray(inner) ? <SettingList config={config} list={inner} path={at} cell={cell} /> : <SettingValues config={config} value={inner} path={at} cell={cell} />}</div>;
    })}
  </>;
}

function ConfigCard({ config, locked, onSave, draft, onDraft, expanded, onToggle }) {
  const data = config.data;

  const setAtPath = (object, path, value) => {
    if (!path.length) return value;
    const [head, ...rest] = path;
    const base = Array.isArray(object) ? [...object] : { ...(object || {}) };
    base[head] = setAtPath(base[head], rest, value);
    return base;
  };
  const handlePathUpdate = (path, value) => onSave(config, () => setAtPath(data, path, value));
  const handleRawSave = async () => {
    if (await onSave(config, () => JSON.parse(draft.text), draft.from)) onDraft(null);
  };

  const cell = (path, value, label) => <ValueCell value={value} label={label} unit={unitOf(config.config_key, path)} locked={locked} onSave={(next) => handlePathUpdate(path, next)} />;
  const values = Array.isArray(data) ? <SettingList config={config} list={data} path={[]} cell={cell} />
    : data && typeof data === "object" ? <SettingValues config={config} value={data} cell={cell} /> : <p className={plainRow}>{formatValue(data)}</p>;
  return <PricingRow name={config.name} facts={draft ? "Text edit not saved" : settingFacts(config)} open={expanded} onToggle={onToggle}>
    {draft ? <CardBody className="space-y-3"><Textarea aria-label="Setting as text" value={draft.text} disabled={locked} onChange={(event) => onDraft({ ...draft, text: event.target.value })} rows={Math.min(20, draft.text.split("\n").length + 1)} className="u-nums" /><div className="grid grid-cols-2 gap-2"><Button variant="ghost" className="w-full" disabled={locked} onClick={() => onDraft(null)}>Cancel</Button><Button className="w-full" onClick={handleRawSave} loading={locked}>Save</Button></div></CardBody> : <>{values}{canEditPricing() && <div className="border-t border-zinc-200 px-1"><Button variant="ghost" disabled={locked} onClick={() => onDraft({ text: JSON.stringify(data, null, 2), from: data })}>Edit as text</Button></div>}</>}
  </PricingRow>;
}

function LawnBracketsTab({ rows, save, locked }) {
  const [picked, setPicked] = useState("st_augustine");
  const trackKeys = [...new Set(rows.map((row) => row.track))];
  // A search can leave out the grass that was open.
  const activeTrack = trackKeys.includes(picked) ? picked : trackKeys[0];
  const handleCellUpdate = (sqft, tier, newPrice) => save("lawn", "Lawn prices", () => af(`/admin/pricing-config/lawn-brackets/${activeTrack}`, {
        method: "PUT",
        body: JSON.stringify({
          brackets: [{ sqft_bracket: sqft, tier, monthly_price: newPrice }],
        }),
      }));
  if (rows.length === 0) return <ActionFeedback>No lawn prices found.</ActionFeedback>;
  return <Card><CardHeader><CardTitle className="text-16">Monthly lawn prices</CardTitle></CardHeader><CardBody className="space-y-4">
    <Tabs value={activeTrack} onValueChange={setPicked}><TabList aria-label="Lawn type" className="u-scroll-strip">{trackKeys.map((track) => <Tab key={track} value={track} className="shrink-0">{LAWN_NAMES[track] || track}</Tab>)}</TabList></Tabs>
    {LAWN_TABLES_FOR_OLD_QUOTES[activeTrack] && <p className="text-ui-body text-ink-secondary">This table prices only quotes made before {LAWN_TABLES_FOR_OLD_QUOTES[activeTrack]}. New {LAWN_NAMES[activeTrack]} quotes use the St. Augustine table.</p>}
    <Table key={activeTrack} aria-label="Monthly lawn prices"><THead><TR><TH className="!px-1">Sq ft</TH>{LAWN_TIERS.map(([tier, times]) => <TH key={tier} align="right" className="!px-1">{times} visits</TH>)}</TR></THead><TBody>{rows.filter((row) => row.track === activeTrack).map((row) => <TR key={row.id}><TD nums className="!px-1 !py-1 !align-middle">{row.sqft.toLocaleString()}</TD>{LAWN_TIERS.map(([tier]) => <TD key={tier} align="right" className="!px-1 !py-1"><ValueCell unit="money" value={numberOrNull(row.prices[tier])} locked={locked} onSave={(value) => handleCellUpdate(row.sqft, tier, value)} /></TD>)}</TR>)}</TBody></Table>
  </CardBody></Card>;
}

const ruleName = (key) => SERVICE_LABELS[key] || fieldLabel("", [key]);
const percentOff = (rule) => {
  if (rule.exclude_from_pct_discount) return "No percent off";
  return rule.max_discount_pct == null ? "Full tier discount" : `Up to ${valueText(Number(rule.max_discount_pct), "percent")} off`;
};
const ruleFacts = (rule) => [
  percentOff(rule),
  rule.tier_qualifier && "Counts toward tier",
  rule.flat_credit != null && `${valueText(Number(rule.flat_credit), "money")} credit${rule.flat_credit_min_tier ? `, ${ruleName(rule.flat_credit_min_tier)} and up` : ""}`,
].filter(Boolean).join(" · ");

function DiscountRule({ rule, startOpen, locked, onUpdate }) {
  const [open, setOpen] = useState(startOpen);
  const name = ruleName(rule.service_key);
  const row = (field, label, value, unit) => <div className={plainRow}><span>{label}</span><ValueCell value={value} unit={unit} label={`${name}: ${label}`} locked={locked} onSave={(next) => onUpdate(rule.service_key, field, next)} /></div>;
  return <PricingRow name={name} facts={ruleFacts(rule)} open={open} onToggle={() => setOpen(!open)}>
    {row("tier_qualifier", "Counts toward tier", rule.tier_qualifier)}
    {row("exclude_from_pct_discount", "No percent off", rule.exclude_from_pct_discount)}
    {rule.max_discount_pct != null && row("max_discount_pct", "Most percent off", numberOrNull(rule.max_discount_pct), "percent")}
    {rule.flat_credit != null && row("flat_credit", "Credit", numberOrNull(rule.flat_credit), "money")}
    {rule.flat_credit_min_tier && <p className={plainRow}><span>Credit starts at</span><span className="px-2">{ruleName(rule.flat_credit_min_tier)}</span></p>}
    {rule.notes && <p className={cn(plainRow, "text-ink-secondary")}>{rule.notes}</p>}
  </PricingRow>;
}

function DiscountRulesTab({ rows, save, locked }) {
  const handleUpdate = (serviceKey, field, value) => save("rules", "Discount rules", () => af(`/admin/pricing-config/discount-rules/${serviceKey}`, {
        method: "PUT",
        body: JSON.stringify({ [field]: value }),
      }));
  if (rows.length === 0) return <ActionFeedback>No discount rules found.</ActionFeedback>;
  return <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden"><h3 className="m-0 px-4 py-3 text-16 font-medium text-ink-primary">Discounts by service</h3>{rows.map((rule) => <DiscountRule key={rule.id} rule={rule} startOpen={rows.length === 1} locked={locked} onUpdate={handleUpdate} />)}</Card>;
}

const historyName = (key) => settingTitle({ config_key: key, name: fieldLabel("", [key]) });
// An update that shipped with the app is saved under its file name.
const changedBy = (name) => !name || /^migration/.test(name) ? "App update" : name;

function AuditLog({ query, read }) {
  const [logs, setLogs] = useState([]);
  const [loadError, setLoadError] = useState("");
  // Waits for a save that is still on its way, so that edit is in the list too.
  const loadLogs = useCallback(() => read(() => af("/admin/pricing-config/audit-log?limit=all")
    .then((data) => { setLogs(data.logs || []); setLoadError(""); })
    .catch((error) => setLoadError(error.message))), [read]);
  useEffect(() => { loadLogs(); }, [loadLogs]);
  if (loadError) return <ActionFeedback error onRetry={loadLogs}>Could not load recent changes: {loadError}</ActionFeedback>;
  const found = query.trim() ? logs.filter((log) => inHistory(log, query)) : logs.slice(0, 30);
  if (found.length === 0) return null;
  return <Card><CardHeader><CardTitle className="text-16">Recent changes</CardTitle></CardHeader><CardBody className="divide-y divide-zinc-200">{found.map((log, index) => <div key={`${log.config_key}-${log.changed_at}-${index}`} className="py-2 text-ui-body text-ink-secondary"><span className="font-medium text-zinc-900 u-nums">{historyName(log.config_key)}</span><span className="block u-nums">{[formatDate(log.changed_at, true), changedBy(log.changed_by), log.reason].filter(Boolean).join(" · ")}</span></div>)}</CardBody></Card>;
}

function ServiceHeading({ label, onBack }) {
  return <div className="flex items-center gap-2"><Button variant="ghost" onClick={onBack}><ChevronLeft size={17} aria-hidden /> All prices</Button><h2 className="text-18 font-medium text-zinc-900">{label}</h2></div>;
}

// Every saved edit and every rule change, one search over both.
function PricingHistory({ read, onBack }) {
  const [query, setQuery] = useState("");
  return <div className="space-y-5 text-ui-body text-ink-primary">
    <ServiceHeading label="Price history" onBack={onBack} />
    <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} />
    <AuditLog query={query} read={read} />
    <ChangelogTab query={query} />
  </div>;
}

function ServiceList({ onOpen }) {
  return <Card><div className="divide-y divide-zinc-200">{[...SERVICES, { key: "history", label: "Price history" }].map(({ key, label }) => <button key={key} type="button" onClick={() => onOpen(key)} className="flex min-h-12 w-full items-center justify-between gap-3 px-4 text-left text-16 font-medium text-zinc-900 u-focus-ring hover:bg-zinc-50">{label}<ChevronRight size={17} className="text-ink-secondary" aria-hidden /></button>)}</div></Card>;
}

// What the open service or the search shows of the three lists. A search needs all of them, so
// a list that could not be read is named instead of "No prices match."
function PriceLists({ lists, service, inView, onRetry, locked, save, onSave, drafts, onDraft }) {
  // The rows on the page when a save starts stay until the next search or service (the `key`
  // of this list), so a row found by its old price does not vanish when that price changes.
  const [kept, setKept] = useState([]);
  const [opened, setOpened] = useState(null);
  if (!lists) return <ActionFeedback className="min-h-20">Loading prices...</ActionFeedback>;
  const failures = [["prices", lists.settings], ["lawn prices", lists.lawn, "lawn"], ["discount rules", lists.rules, "waveguard"]]
    .filter(([, list, owner]) => list.error && (!service || !owner || owner === service));
  const [settings, lawn, rules] = [lists.settings, lists.lawn, lists.rules].map((list) => list.rows.filter((row) => inView(row) || kept.includes(row.id)));
  const shown = [...settings, ...lawn, ...rules].map((row) => row.id);
  // A list that opens one setting at a time. The only one on the page, or the only one found, starts open.
  const only = settings.length === 1 && (!service || shown.length === 1) ? settings[0].id : null;
  const keep = (send) => (...change) => { setKept(shown); return send(...change); };
  return <>
    {failures.map(([name, list]) => <ActionFeedback key={name} error onRetry={onRetry}>Could not load {name}: {list.error}</ActionFeedback>)}
    {(lawn.length > 0 || (service === "lawn" && !lists.lawn.error)) && <LawnBracketsTab rows={lawn} save={keep(save)} locked={locked} />}
    {(rules.length > 0 || (service === "waveguard" && !lists.rules.error)) && <DiscountRulesTab rows={rules} save={keep(save)} locked={locked} />}
    {settings.length > 0 && <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">{settings.map((config) => {
      const expanded = (opened ?? only) === config.id;
      return <ConfigCard key={config.id} config={config} locked={locked} onSave={keep(onSave)} draft={drafts[config.id]} onDraft={(draft) => onDraft(config.id, draft)} expanded={expanded} onToggle={() => setOpened(expanded ? "" : config.id)} />;
    })}</Card>}
    {shown.length === 0 && failures.length === 0 && <p className="py-8 text-center text-ink-secondary">{service ? "No prices saved for this service." : "No prices match."}</p>}
  </>;
}

// While prices are being read or saved every price box is locked. So a save always
// starts from what the screen shows, is sent at once, and two edits never race. A failed
// save shows above the settings: its card can be closed when the server answers.
function useSaves(lastRequest) {
  const [running, setRunning] = useState(0);
  const [failures, setFailures] = useState({});
  const own = useRef(Promise.resolve());
  const last = lastRequest || own;
  const track = useCallback((request) => {
    setRunning((count) => count + 1);
    last.current = request.finally(() => setRunning((count) => count - 1));
    return last.current;
  }, [last]);
  // A read waits for the request before it: it must not bring back a price from before a save.
  const read = useCallback((task) => track(last.current.then(task)), [track, last]);
  const save = useCallback((key, name, task) => {
    const setFailure = (text) => setFailures((all) => ({ ...all, [key]: text }));
    setFailure("");
    return track(task().then(() => true, (error) => { setFailure(`Save failed: ${name}. ${error.message}`); return false; }));
  }, [track]);
  return { read, save, locked: running > 0, failures: Object.values(failures).filter(Boolean), clearFailures: () => setFailures({}) };
}

function SaveFailures({ failures }) {
  const box = useRef(null);
  const text = failures.join("\n");
  useEffect(() => { if (text) box.current.scrollIntoView?.({ block: "center" }); }, [text]);
  return text && <div ref={box} className="mb-5">{failures.map((failure) => <ActionFeedback key={failure} error>{failure}</ActionFeedback>)}</div>;
}

// The settings, the lawn prices and the discount rules are read together, when a service opens
// and after every save: a rule saved in one list can change a setting in another.
function usePriceSettings({ read, save }) {
  const [lists, setLists] = useState(null);
  const readLists = useCallback(async () => {
    const list = (request, toRows) => request.then((data) => ({ rows: toRows(data) }), (error) => ({ rows: [], error: error.message }));
    const [settings, lawn, rules] = await Promise.all([
      list(af("/admin/pricing-config"), settingRows),
      list(af("/admin/pricing-config/lawn-brackets"), lawnRows),
      list(af("/admin/pricing-config/discount-rules"), ruleRows),
    ]);
    setLists({ settings, lawn, rules });
  }, []);
  const loadLists = useCallback(() => read(readLists), [read, readLists]);
  const saveThenRead = (key, name, task) => save(key, name, async () => { await task(); await readLists(); });

  // A save replaces a whole setting, so one built on an older copy would put an old value
  // back. Each save names the copy it started from, and the server refuses any other. A box
  // starts from what the screen shows; text comes with the copy it was made from (`textFrom`).
  const saveData = (config, change, textFrom) => saveThenRead(config.config_key, config.name, async () => {
    const expected = textFrom === undefined ? config.data : textFrom; // text can start from an empty setting
    const data = change();
    try {
      await af(`/admin/pricing-config/${config.config_key}`, { method: "PUT", body: JSON.stringify({ data, expected }) });
    } catch (error) {
      if (error.status !== 409) throw error;
      await readLists();
      throw new Error(`${error.message} ${textFrom === undefined ? "The current values are shown now." : "Cancel to see the current values."}`);
    }
  });
  return { lists, loadLists, saveThenRead, saveData };
}

// The Prices tab: a list of services, one open service, or a search across all. It stays
// mounted behind the other Pricing tabs (`open` is false there), so a text edit that is not
// saved yet is kept, and a failed save shows on every tab. Margins waits for `lastRequest`,
// the last price read or save on its way.
export default function PricingLogicPanel({ open = true, lastRequest }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const { failures, clearFailures, locked: busy, ...saves } = useSaves(lastRequest);
  const locked = busy || !open;
  const { lists, loadLists, saveThenRead, saveData } = usePriceSettings(saves);
  // Text edits that are not saved yet, each with the copy it was made from. They stay
  // when another service opens.
  const [drafts, setDrafts] = useState({});

  const linkedService = searchParams.get("service");
  const service = serviceFromParam(linkedService);
  // Opening Prices or a service reads the prices again: they also change outside this page.
  useEffect(() => { if (open) loadLists(); }, [loadLists, service, open]);
  const searching = query.trim() !== "";
  const openService = (key) => {
    // Leaving a price box saves it, also when the tap does not move the focus.
    document.activeElement?.blur?.();
    clearFailures();
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("focus");
    if (key) nextParams.set("service", key);
    else nextParams.delete("service");
    setSearchParams(nextParams);
  };

  const inView = (row) => searching ? inSearch(row, query) : row.category === service;

  return <><SaveFailures failures={failures} />{linkedService === "history" ? open && <PricingHistory read={saves.read} onBack={() => openService(null)} /> : <div hidden={!open} className="space-y-5 text-ui-body text-ink-primary">
    <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} />
    {!searching && !service && <ServiceList onOpen={openService} />}
    {!searching && service && <ServiceHeading label={SERVICE_LABELS[service]} onBack={() => openService(null)} />}
    {(searching || service) && <PriceLists key={searching ? `search ${query}` : service} lists={lists} service={searching ? null : service} inView={inView} onRetry={loadLists} locked={locked} save={saveThenRead} onSave={saveData} drafts={drafts} onDraft={(key, draft) => setDrafts((all) => ({ ...all, [key]: draft }))} />}
  </div>}</>;
}
