import React, { useCallback, useEffect, useRef, useState } from "react";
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
  Switch,
  Table,
  TBody,
  TD,
  Textarea,
  TH,
  THead,
  TR,
} from "../ui";
import { matchesAllCatalogTokens, tokenizeCatalogText } from "../../lib/catalog-search";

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
    if (!r.ok) throw Object.assign(new Error(body.error || `HTTP ${r.status}`), { status: r.status, data: body.data });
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
  exclusion: "one_time", flea: "one_time", stinging: "one_time", german_roach: "one_time", german_roach_initial: "one_time",
};
const serviceFromParam = (param) => SERVICE_LABELS[param] ? param : SERVICE_OF_QUOTE_LINE[param] || null;

// Search reads "Pre-Slab", "pre_slab" and "preSlab" as the same words, and
// "$1,295" as 1295. Every typed word has to match.
const searchWords = (text) => tokenizeCatalogText(String(text).replace(/([a-z])([A-Z])/g, "$1 $2"));
const matchesSearch = (text, query) => matchesAllCatalogTokens(searchWords(text), searchWords(query.replace(/[$,]/g, "")));
const configText = (config) => [config.name, config.config_key, config.description, SERVICE_LABELS[config.category], JSON.stringify(config.data)].join(" ");
const LAWN_TABLE_TEXT = "Lawn monthly price brackets table St. Augustine Bermuda Zoysia Bahia square feet applications per year standard enhanced premium";
const DISCOUNT_RULES_TEXT = "WaveGuard service discount rules tier qualifier max discount percent exclude flat credit min tier";

const formatDate = (value, includeSeconds = false) => value ? new Date(value).toLocaleString(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  second: includeSeconds ? "2-digit" : undefined,
}) : "—";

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
  "onetime_pest.floor": "Applies to quotes made before 11-26 and to apartment/condo (bedroom-priced) quotes. New house quotes use a fixed $199 / 1.8x / 10% minimum.",
  "onetime_pest.multiplier": "Applies to quotes made before 11-26 and to apartment/condo (bedroom-priced) quotes. New house quotes use a fixed $199 / 1.8x / 10% minimum.",
  "onetime_lawn.recurringPerAppMultiplier": "Applies to quotes made before the one-price lawn rule, as do the treatment multipliers below. New quotes use a fixed 1.8x of the St. Augustine price, plus 20% for insect or fungus work.",
};
// The lawn tables that price only quotes made before the one-price lawn rule: a new quote for these grasses reads the St. Augustine table.
const LAWN_TABLES_FOR_OLD_QUOTES = ["bermuda", "zoysia"];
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
    const qs = "?limit=500";
    af(`/admin/pricing-config/changelog${qs}`)
      .then((data) => { setEntries(data.entries || []); setLoadError(""); })
      .catch((error) => { setEntries([]); setLoadError(error.message); })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { loadEntries(); }, [loadEntries]);

  const found = entries.filter((entry) => matchesSearch(JSON.stringify(entry), query));
  return (
    <Card>
      <CardHeader><CardTitle className="text-16">Rule changes</CardTitle></CardHeader>
      <CardBody>
        {loading ? <ActionFeedback>Loading rule changes...</ActionFeedback> : loadError ? <ActionFeedback error onRetry={loadEntries}>Could not load rule changes: {loadError}</ActionFeedback> : found.length === 0 ? (
          <p className="py-8 text-center text-ink-secondary">{entries.length === 0 ? "No rule changes yet." : "No rule changes match."}</p>
        ) : (
          <Table className="min-w-[820px]" aria-label="Rule changes">
            <THead><TR><TH>Changed at</TH><TH>Version</TH><TH>Category</TH><TH>Summary</TH><TH>Changed by</TH></TR></THead>
            <TBody>{found.map((entry) => {
              const open = expandedId === entry.id;
              return <React.Fragment key={entry.id}>
                <TR className="cursor-pointer" onClick={() => setExpandedId(open ? null : entry.id)} aria-expanded={open}>
                  <TD nums>{formatDate(entry.changed_at)}</TD><TD nums>{entry.version_from}{entry.version_from !== entry.version_to ? ` → ${entry.version_to}` : ""}</TD><TD><Badge tone={CATEGORY_TONES[entry.category] || "neutral"}>{entry.category}</Badge></TD><TD className="font-medium">{entry.summary}</TD><TD>{entry.changed_by}</TD>
                </TR>
                {open && <TR><TD colSpan="5" className="bg-zinc-50 p-4">
                  <div className="space-y-4">
                    <div><div className="font-medium text-zinc-900">Rationale</div><p className="mt-1 text-ui-body text-zinc-700">{entry.rationale || "—"}</p></div>
                    {Array.isArray(entry.affected_services) && entry.affected_services.length > 0 && <div><div className="font-medium text-zinc-900">Affected services</div><p className="mt-1 text-ui-body text-zinc-700">{entry.affected_services.join(", ")}</p></div>}
                    {(entry.before_value != null || entry.after_value != null) && <div className="grid gap-3 md:grid-cols-2"><JsonBlock title="Before" value={entry.before_value} /><JsonBlock title="After" value={entry.after_value} /></div>}
                  </div>
                </TD></TR>}
              </React.Fragment>;
            })}</TBody>
          </Table>
        )}
      </CardBody>
    </Card>
  );
}

function JsonBlock({ title, value }) {
  return <div><div className="mb-1 font-medium text-zinc-900">{title}</div><pre className="max-h-48 overflow-auto rounded-md border-hairline border-zinc-200 bg-white p-3 text-ui-body text-zinc-700 u-nums">{value == null ? "—" : prettyJson(value)}</pre></div>;
}

function EditCell({ value, disabled, locked, onSave }) {
  const [draft, setDraft] = useState(null); // the typed text, or null while closed
  useEffect(() => { if (locked) setDraft(null); }, [locked]); // prices can change while locked
  const type = typeof value === "number" ? "number" : "text";
  const finish = () => {
    setDraft(null);
    const next = type === "number" ? Number(draft) : draft;
    // A blank box is no edit, never a zero. A typed 0 is an edit.
    if (draft.trim() !== "" && !Number.isNaN(next) && next !== value) onSave(next);
  };
  if (draft !== null) return <Input autoFocus type={type} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={finish} onKeyDown={(event) => { if (event.key === "Enter") finish(); if (event.key === "Escape") setDraft(null); }} className="min-w-20 text-right u-nums" />;
  return <button type="button" disabled={disabled} aria-busy={locked} onClick={() => setDraft(String(value))} className="min-h-11 min-w-20 rounded-sm px-2 text-right text-ui-body text-zinc-900 u-focus-ring u-nums enabled:hover:bg-zinc-100 disabled:cursor-default aria-busy:opacity-50" title={canEditPricing() ? "Click to edit" : "Read-only — pricing edits are admin-only"}>{type === "number" ? (value < 1 && value > 0 ? `${(value * 100).toFixed(1)}%` : value.toLocaleString(undefined, { minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 4 })) : value}</button>;
}

// One stored value: a switch for yes or no, a box for a number or a word, a dash
// where nothing is stored. `locked` while prices are being read or saved.
function ValueCell({ value: stored, label, locked, onSave }) {
  const [sending, setSending] = useState(null);
  const value = sending ?? stored;
  if (value == null || typeof value === "object") return formatValue(value);
  const disabled = locked || !canEditPricing();
  const save = async (next) => { setSending(next); await onSave(next); setSending(null); };
  return typeof value === "boolean"
    ? <Switch checked={value} disabled={disabled} aria-label={label} onChange={save} />
    : <EditCell value={value} disabled={disabled} locked={locked} onSave={save} />;
}

function ConfigCard({ config, locked, onSave, draft, onDraft, only }) {
  const data = config.data;
  // The only card on the page starts open; a tap then decides.
  const [toggled, setToggled] = useState(null);
  const expanded = toggled ?? only;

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

  const renderArray = (array, parentPath = null) => {
    if (array.length === 0) return <p className="text-ink-secondary">Empty</p>;
    const parentKey = Array.isArray(parentPath) && parentPath.length > 0 ? parentPath : null;
    const first = array[0];
    if (typeof first !== "object" || Array.isArray(first)) return <pre className="overflow-auto rounded-md bg-zinc-50 p-3 text-ui-body text-zinc-700 u-nums">{JSON.stringify(array, null, 2)}</pre>;
    const columns = Object.keys(first);
    return <Table className="min-w-[580px]"><THead><TR>{columns.map((column) => <TH key={column}>{column.replace(/_/g, " ")}</TH>)}</TR></THead><TBody>{array.map((row, rowIndex) => <TR key={`row-${rowIndex}`}>{columns.map((column) => <TD key={column}>{parentKey ? <ValueCell value={row[column]} label={`${column.replace(/_/g, " ")}, row ${rowIndex + 1}`} locked={locked} onSave={(value) => handlePathUpdate([...parentKey, rowIndex, column], value)} /> : formatValue(row[column])}</TD>)}</TR>)}</TBody></Table>;
  };

  const renderValue = (key, value, parentPath = []) => {
    const path = [...parentPath, key];
    if (Array.isArray(value)) return <div key={key} className="mb-3 border-l-2 border-zinc-200 pl-3"><div className="mb-2 font-medium capitalize text-zinc-900">{key.replace(/_/g, " ")}</div>{renderArray(value, path)}</div>;
    if (typeof value === "object" && value !== null) return <div key={key} className="mb-3 border-l-2 border-zinc-200 pl-3"><div className="mb-2 font-medium capitalize text-zinc-900">{key.replace(/_/g, " ")}</div>{Object.entries(value).map(([nestedKey, nestedValue]) => renderValue(nestedKey, nestedValue, path))}</div>;
    return <div key={key} className="flex min-h-11 items-center justify-between gap-3 border-b border-zinc-100 py-1"><span className="capitalize text-ink-secondary">{key.replace(/_/g, " ")}{!parentPath.length && fieldHelp(config.config_key, key) && <span className="mt-0.5 block text-ui-body normal-case text-ink-tertiary">{fieldHelp(config.config_key, key)}</span>}</span><ValueCell value={value} label={key.replace(/_/g, " ")} locked={locked} onSave={(nextValue) => handlePathUpdate(path, nextValue)} /></div>;
  };

  const isObject = typeof data === "object" && data !== null && !Array.isArray(data);
  return <Card>
    <CardHeader className="flex flex-wrap items-center justify-between gap-3">
      <button type="button" onClick={() => setToggled(!expanded)} className="flex min-h-11 flex-1 items-center gap-2 text-left text-ui-body font-medium text-zinc-900 u-focus-ring" aria-expanded={expanded}>{expanded ? <ChevronDown size={17} aria-hidden /> : <ChevronRight size={17} aria-hidden />}{config.name}</button>
      {expanded && canEditPricing() && <Button variant="secondary" size="sm" disabled={locked} onClick={() => onDraft(draft ? null : { text: JSON.stringify(data, null, 2), from: data })}>{draft ? "Structured" : "Raw JSON"}</Button>}
    </CardHeader>
    {expanded && <CardBody className="space-y-3">{draft ? <><Textarea aria-label="Configuration JSON" value={draft.text} disabled={locked} onChange={(event) => onDraft({ ...draft, text: event.target.value })} rows={Math.min(20, draft.text.split("\n").length + 1)} className="u-nums" /><div className="flex gap-2"><Button onClick={handleRawSave} loading={locked}>Save</Button><Button variant="secondary" disabled={locked} onClick={() => onDraft(null)}>Cancel</Button></div></> : isObject ? Object.entries(data).map(([key, value]) => renderValue(key, value)) : Array.isArray(data) ? renderArray(data) : <pre className="overflow-auto rounded-md bg-zinc-50 p-3 text-ui-body text-zinc-700 u-nums">{JSON.stringify(data, null, 2)}</pre>}</CardBody>}
  </Card>;
}

function LawnBracketsTab({ read, save, locked, open }) {
  const [tracks, setTracks] = useState({});
  const [loading, setLoading] = useState(true);
  const [activeTrack, setActiveTrack] = useState("st_augustine");
  const [loadError, setLoadError] = useState("");
  const tiers = ["standard", "enhanced", "premium"];
  const trackLabels = { st_augustine: "St. Augustine", bermuda: "Bermuda", zoysia: "Zoysia", bahia: "Bahia" };
  const readBrackets = useCallback(() => af("/admin/pricing-config/lawn-brackets")
    .then((data) => { setTracks(data.tracks || {}); setLoadError(""); })
    .catch((nextError) => setLoadError(nextError.message))
    .finally(() => setLoading(false)), []);
  useEffect(() => { if (open) read(readBrackets); }, [read, readBrackets, open]);
  const handleCellUpdate = (sqft, tier, newPrice) => save("lawn", "Lawn prices", async () => {
    await af(`/admin/pricing-config/lawn-brackets/${activeTrack}`, {
        method: "PUT",
        body: JSON.stringify({
          brackets: [{ sqft_bracket: sqft, tier, monthly_price: newPrice }],
        }),
      });
    await readBrackets(); // show what is stored, not what was typed
  });
  if (loading) return <ActionFeedback>Loading brackets...</ActionFeedback>;
  if (loadError) return <ActionFeedback error onRetry={() => { setLoading(true); read(readBrackets); }}>Could not load lawn brackets: {loadError}</ActionFeedback>;
  const trackKeys = Object.keys(tracks);
  if (trackKeys.length === 0) return <ActionFeedback>No bracket data found. Run the pricing_config migration first.</ActionFeedback>;
  const trackData = tracks[activeTrack] || [];
  const squareFootBrackets = [...new Set(trackData.map((row) => row.sqft_bracket))].sort((a, b) => a - b);
  return <Card><CardHeader><CardTitle className="text-16">Monthly price brackets</CardTitle></CardHeader><CardBody className="space-y-4">
    <div className="flex flex-wrap gap-2" aria-label="Lawn type">{trackKeys.map((track) => <Button key={track} variant={activeTrack === track ? "primary" : "secondary"} aria-pressed={activeTrack === track} onClick={() => setActiveTrack(track)}>{trackLabels[track] || track}</Button>)}</div>
    {LAWN_TABLES_FOR_OLD_QUOTES.includes(activeTrack) && <p className="text-ui-body text-ink-secondary">This table prices only quotes made before the one-price lawn rule. New {trackLabels[activeTrack]} quotes use the St. Augustine table.</p>}
    <Table key={activeTrack} className="min-w-[650px]" aria-label="Monthly lawn price brackets"><THead><TR><TH>Lawn SqFt</TH>{tiers.map((tier) => <TH key={tier} align="right">{tier === "standard" ? "6 applications / yr" : tier === "enhanced" ? "9 applications / yr" : "12 applications / yr"}</TH>)}</TR></THead><TBody>{squareFootBrackets.map((squareFeet) => <TR key={squareFeet}><TD nums>{squareFeet.toLocaleString()}</TD>{tiers.map((tier) => { const row = trackData.find((item) => item.sqft_bracket === squareFeet && item.tier === tier); return <TD key={tier} align="right"><span className="mr-1 text-ink-secondary">$</span><ValueCell value={numberOrNull(row?.monthly_price)} locked={locked} onSave={(value) => handleCellUpdate(squareFeet, tier, value)} /></TD>; })}</TR>)}</TBody></Table>
  </CardBody></Card>;
}

function DiscountRulesTab({ read, save, locked, open }) {
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const readRules = useCallback(() => af("/admin/pricing-config/discount-rules")
    .then((data) => { setRules(data.rules || []); setLoadError(""); })
    .catch((nextError) => setLoadError(nextError.message))
    .finally(() => setLoading(false)), []);
  useEffect(() => { if (open) read(readRules); }, [read, readRules, open]);
  const handleUpdate = (serviceKey, field, value) => save("rules", "Discount rules", async () => {
    await af(`/admin/pricing-config/discount-rules/${serviceKey}`, {
        method: "PUT",
        body: JSON.stringify({ [field]: value }),
      });
    await readRules();
  });
  if (loading) return <ActionFeedback>Loading discount rules...</ActionFeedback>;
  if (loadError) return <ActionFeedback error onRetry={() => { setLoading(true); read(readRules); }}>Could not load discount rules: {loadError}</ActionFeedback>;
  if (rules.length === 0) return <ActionFeedback>No discount rules found. Run the pricing_config migration.</ActionFeedback>;
  return <Card><CardHeader><CardTitle className="text-16">Service discount rules</CardTitle></CardHeader><CardBody><Table className="min-w-[900px]" aria-label="Service discount rules"><THead><TR><TH>Service</TH><TH align="center">Tier qualifier</TH><TH align="center">Max discount</TH><TH align="center">Exclude %</TH><TH align="center">Flat credit</TH><TH align="center">Min tier</TH><TH>Notes</TH></TR></THead><TBody>{rules.map((rule) => <TR key={rule.service_key}><TD className="font-medium capitalize">{rule.service_key.replace(/_/g, " ")}</TD><TD align="center"><ValueCell value={rule.tier_qualifier} label={`${rule.service_key} tier qualifier`} locked={locked} onSave={(value) => handleUpdate(rule.service_key, "tier_qualifier", value)} /></TD><TD align="center"><ValueCell value={numberOrNull(rule.max_discount_pct)} locked={locked} onSave={(value) => handleUpdate(rule.service_key, "max_discount_pct", value)} /></TD><TD align="center"><ValueCell value={rule.exclude_from_pct_discount} label={`${rule.service_key} exclude from percent discount`} locked={locked} onSave={(value) => handleUpdate(rule.service_key, "exclude_from_pct_discount", value)} /></TD><TD align="center"><ValueCell value={numberOrNull(rule.flat_credit)} locked={locked} onSave={(value) => handleUpdate(rule.service_key, "flat_credit", value)} /></TD><TD align="center" className="capitalize">{rule.flat_credit_min_tier || "—"}</TD><TD className="max-w-[240px] truncate text-ink-secondary" title={rule.notes || ""}>{rule.notes || "—"}</TD></TR>)}</TBody></Table></CardBody></Card>;
}

function AuditLog({ query }) {
  const [logs, setLogs] = useState([]);
  const [loadError, setLoadError] = useState("");
  const loadLogs = useCallback(() => {
    af("/admin/pricing-config/audit-log?limit=30")
      .then((data) => { setLogs(data.logs || []); setLoadError(""); })
      .catch((error) => setLoadError(error.message));
  }, []);
  useEffect(() => { if (open) loadLogs(); }, [loadLogs, open]);
  if (loadError) return <ActionFeedback error onRetry={loadLogs}>Could not load recent changes: {loadError}</ActionFeedback>;
  const found = logs.filter((log) => matchesSearch(JSON.stringify(log), query));
  if (found.length === 0) return null;
  return <Card><CardHeader><CardTitle className="text-16">Recent changes</CardTitle></CardHeader><CardBody className="divide-y divide-zinc-200">{found.map((log, index) => <div key={`${log.config_key}-${log.changed_at}-${index}`} className="py-2 text-ui-body text-ink-secondary"><span className="font-medium text-zinc-900 u-nums">{log.config_key}</span> changed by <span className="text-zinc-900">{log.changed_by || "admin"}</span> — <span className="u-nums">{formatDate(log.changed_at, true)}</span>{log.reason && <span> ({log.reason})</span>}</div>)}</CardBody></Card>;
}

const SearchBox = ({ value, onChange }) => <Input type="search" aria-label="Search" value={value} onChange={(event) => onChange(event.target.value)} />;

function ServiceHeading({ label, onBack }) {
  return <div className="flex items-center gap-2"><Button variant="ghost" onClick={onBack}><ChevronLeft size={17} aria-hidden /> All prices</Button><h2 className="text-18 font-medium text-zinc-900">{label}</h2></div>;
}

// Every saved edit and every rule change, one search over both.
function PricingHistory({ onBack }) {
  const [query, setQuery] = useState("");
  return <div className="space-y-5 text-ui-body text-ink-primary">
    <ServiceHeading label="Price history" onBack={onBack} />
    <SearchBox value={query} onChange={setQuery} />
    <AuditLog query={query} />
    <ChangelogTab query={query} />
  </div>;
}

function ServiceList({ onOpen }) {
  return <Card><CardBody className="divide-y divide-zinc-200 p-0">{[...SERVICES, { key: "history", label: "Price history" }].map(({ key, label }) => <button key={key} type="button" onClick={() => onOpen(key)} className="flex min-h-12 w-full items-center justify-between gap-3 px-4 text-left text-16 font-medium text-zinc-900 u-focus-ring hover:bg-zinc-50">{label}<ChevronRight size={17} className="text-ink-secondary" aria-hidden /></button>)}</CardBody></Card>;
}

// `alone` = no lawn table or discount table above these cards.
function PriceCards({ configs, loading, loadError, onRetry, locked, onSave, drafts, onDraft, alone, emptyText }) {
  if (loading) return <ActionFeedback className="min-h-20">Loading prices...</ActionFeedback>;
  if (loadError) return <ActionFeedback error onRetry={onRetry}>Could not load prices: {loadError}</ActionFeedback>;
  if (configs.length === 0) return alone ? <p className="py-8 text-center text-ink-secondary">{emptyText}</p> : null;
  return <div className="space-y-3">{configs.map((config) => <ConfigCard key={config.config_key} config={config} locked={locked} onSave={onSave} draft={drafts[config.config_key]} onDraft={(draft) => onDraft(config.config_key, draft)} only={alone && configs.length === 1} />)}</div>;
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

// A save replaces a whole setting, so one built on an older copy would put an old value
// back. Each save names the copy it started from, and the server refuses any other.
function usePriceSettings({ read, save }) {
  const [configs, setConfigs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const loadConfigs = useCallback(() => read(() => af("/admin/pricing-config")
    .then((data) => { setConfigs((data.configs || []).map((config) => ({ ...config, text: configText(config) }))); setLoadError(""); })
    .catch((error) => setLoadError(error.message))
    .finally(() => setLoading(false))), [read]);

  // A box starts from what the screen shows. Text replaces the whole setting, so it
  // comes with the copy it was made from (`textFrom`).
  const saveData = (config, change, textFrom) => save(config.config_key, config.name, async () => {
    const expected = textFrom === undefined ? config.data : textFrom; // text can start from an empty setting
    // The old words stay searchable, so a card found by its old price does not vanish.
    const showStored = (stored) => setConfigs((all) => all.map((item) => item.config_key === config.config_key ? { ...item, data: stored, text: `${item.text} ${JSON.stringify(stored)}` } : item));
    try {
      const data = change();
      const saved = await af(`/admin/pricing-config/${config.config_key}`, { method: "PUT", body: JSON.stringify({ data, expected }) });
      showStored(saved.data ?? data); // the server can tidy a setting as it stores it
    } catch (error) {
      if (error.status !== 409) throw error;
      showStored(error.data);
      throw new Error(`${error.message} ${textFrom === undefined ? "The current values are shown now." : "Cancel to see the current values."}`);
    }
  });
  return { configs, loading, loadError, loadConfigs, retry: () => { setLoading(true); loadConfigs(); }, saveData };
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
  const { configs, loading, loadError, loadConfigs, retry, saveData } = usePriceSettings(saves);
  // Text edits that are not saved yet, each with the copy it was made from. They stay
  // when another service opens.
  const [drafts, setDrafts] = useState({});

  const linkedService = searchParams.get("service");
  const service = serviceFromParam(linkedService);
  // Opening Prices or a service reads the prices again: a rule saved under WaveGuard
  // can change a Rodent setting, and prices also change outside this page.
  useEffect(() => { if (open) loadConfigs(); }, [loadConfigs, service, open]);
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

  const inView = (category, text) => searching ? matchesSearch(text, query) : category === service;
  const shown = configs.filter((config) => SERVICE_LABELS[config.category] && inView(config.category, config.text));
  const showLawnPrices = inView("lawn", LAWN_TABLE_TEXT);
  const showDiscountRules = inView("waveguard", DISCOUNT_RULES_TEXT);

  return <><SaveFailures failures={failures} />{linkedService === "history" ? open && <PricingHistory onBack={() => openService(null)} /> : <div hidden={!open} className="space-y-5 text-ui-body text-ink-primary">
    <SearchBox value={query} onChange={setQuery} />
    {!searching && !service && <ServiceList onOpen={openService} />}
    {!searching && service && <ServiceHeading label={SERVICE_LABELS[service]} onBack={() => openService(null)} />}
    {showLawnPrices && <LawnBracketsTab {...saves} locked={locked} open={open} />}
    {showDiscountRules && <DiscountRulesTab {...saves} locked={locked} open={open} />}
    {(searching || service) && <PriceCards configs={shown} loading={loading} loadError={loadError} onRetry={retry} locked={locked} onSave={saveData} drafts={drafts} onDraft={(key, draft) => setDrafts((all) => ({ ...all, [key]: draft }))} alone={!showLawnPrices && !showDiscountRules} emptyText={searching ? "No prices match." : "No prices saved for this service."} />}
  </div>}</>;
}
