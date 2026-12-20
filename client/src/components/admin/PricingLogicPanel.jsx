import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { getAdminUser } from "../../lib/adminAuth";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  Switch,
  Table,
  TBody,
  TD,
  Textarea,
  TH,
  THead,
  TR,
} from "../ui";

const canEditPricing = () => getAdminUser()?.role === "admin";
const API_BASE = import.meta.env.VITE_API_URL || "/api";

// True once every save now on its way has landed, false if one failed. The tabs wait
// for it: a failed save is never hidden, and Margins never reads a price mid-save.
let onTheWay = Promise.resolve(true);
export async function pricesSaved() {
  let waitedFor;
  let saved = true;
  while (waitedFor !== onTheWay) { // another save can start while this waits
    waitedFor = onTheWay;
    saved = (await waitedFor) && saved;
  }
  return saved;
}
function track(request) {
  const all = Promise.all([onTheWay, request.then(() => true, () => false)]).then((landed) => landed.every(Boolean));
  onTheWay = all;
  all.then(() => { if (onTheWay === all) onTheWay = Promise.resolve(true); });
  return request;
}

const af = (p, o = {}) => {
  const request = fetch(`${API_BASE}${p}`, {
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
  return o.method === "PUT" ? track(request) : request;
};

const TABS = [
  { key: "global", label: "Constants" },
  { key: "lawn", label: "Lawn" },
  { key: "pest", label: "Pest" },
  { key: "tree_shrub", label: "Ornamentals" },
  { key: "palm", label: "Palms" },
  { key: "mosquito", label: "Mosquito" },
  { key: "termite", label: "Termite" },
  { key: "rodent", label: "Rodent" },
  { key: "one_time", label: "One-time" },
  { key: "waveguard", label: "WaveGuard" },
  { key: "products", label: "Products" },
  { key: "proposals", label: "Proposals" },
  { key: "changelog", label: "Changelog" },
];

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

const formatUnitCost = (value, unit) => {
  const numeric = Number(value);
  if (value == null || !Number.isFinite(numeric) || !unit) return "—";
  return `$${numeric.toFixed(numeric >= 10 ? 2 : 4)}/${unit}`;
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

function StatusBadge({ status }) {
  // Main: pending amber, approved green, rejected red. The kit has no success
  // tone, so approved keeps the emphasis tone and pending gets its amber back.
  const tone = status === "pending" ? "warn" : status === "approved" ? "strong" : status === "rejected" ? "alert" : "neutral";
  return <Badge tone={tone}>{status || "Unknown"}</Badge>;
}

// Main coloured a changelog category by what it means: bug red, leak amber,
// everything else plain ink.
const CATEGORY_TONES = { bug: "alert", leak: "warn" };

function PercentBadge({ value }) {
  if (value == null) return null;
  const number = Number(value);
  // A 10%+ proposed change is a "look at this" threshold, not a failure — main
  // painted it amber, and alert red is reserved for genuine alerts.
  return <Badge tone={Math.abs(number) >= 10 ? "warn" : "neutral"}>{number > 0 ? "+" : ""}{number.toFixed(1)}%</Badge>;
}

function ChangelogTab() {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("all");
  const [expandedId, setExpandedId] = useState(null);
  const [loadError, setLoadError] = useState("");

  const loadEntries = useCallback(() => {
    setLoading(true);
    const qs = filter === "all" ? "" : `?category=${encodeURIComponent(filter)}`;
    af(`/admin/pricing-config/changelog${qs}`)
      .then((data) => { setEntries(data.entries || []); setLoadError(""); })
      .catch((error) => { setEntries([]); setLoadError(error.message); })
      .finally(() => setLoading(false));
  }, [filter]);
  useEffect(() => { loadEntries(); }, [loadEntries]);

  const filterOptions = ["all", "bug", "leak", "rule", "cost", "architecture", "documentation", "infrastructure"];
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-end justify-between gap-3">
        <CardTitle className="text-16">Pricing changelog</CardTitle>
        <Field label="Filter"><Select value={filter} onChange={(event) => setFilter(event.target.value)}>{filterOptions.map((option) => <option key={option} value={option}>{option === "all" ? "All categories" : option}</option>)}</Select></Field>
      </CardHeader>
      <CardBody>
        {loading ? <ActionFeedback>Loading changelog...</ActionFeedback> : loadError ? <ActionFeedback error onRetry={loadEntries}>Could not load the changelog: {loadError}</ActionFeedback> : entries.length === 0 ? (
          <p className="py-8 text-center text-ink-secondary">No changelog entries{filter !== "all" ? ` for category “${filter}”` : ""} yet.</p>
        ) : (
          <Table className="min-w-[820px]" aria-label="Pricing changelog">
            <THead><TR><TH>Changed at</TH><TH>Version</TH><TH>Category</TH><TH>Summary</TH><TH>Changed by</TH></TR></THead>
            <TBody>{entries.map((entry) => {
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

function ProposalsTab() {
  const [proposals, setProposals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("pending");
  const [selected, setSelected] = useState(null);
  const [reviewNotes, setReviewNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [loadError, setLoadError] = useState("");

  const loadProposals = useCallback(() => {
    setLoading(true);
    af(
      `/admin/pricing-proposals?status=${encodeURIComponent(statusFilter)}&limit=50`,
    )
      .then((data) => { setProposals(data.proposals || []); setLoadError(""); })
      .catch((error) => { setProposals([]); setLoadError(error.message); })
      .finally(() => setLoading(false));
  }, [statusFilter]);
  useEffect(() => { loadProposals(); }, [loadProposals]);

  const openProposal = (proposal) => { setSelected(proposal); setReviewNotes(proposal.review_notes || ""); };
  const submitAction = async (action) => {
    if (!selected) return;
    setSubmitting(true);
    try {
      const response = await af(
        `/admin/pricing-proposals/${selected.id}/${action}`,
        {
          method: "POST",
          body: JSON.stringify({ review_notes: reviewNotes || null }),
        },
      );
      if (!response?.success) throw new Error(response?.error || "Action failed");
      setFeedback({ error: false, message: action === "approve" ? `Proposal ${selected.id} approved. Changelog id=${response.changelog_id}. Engine caches busted.` : `Proposal ${selected.id} rejected.` });
      setSelected(null); setReviewNotes(""); loadProposals();
    } catch (error) { setFeedback({ error: true, message: error.message || "Action failed" }); }
    finally { setSubmitting(false); setTimeout(() => setFeedback(null), 5000); }
  };

  const statusOptions = ["pending", "approved", "rejected", "all"];
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle className="text-16">Pricing proposals</CardTitle>
        <div className="flex flex-wrap gap-2" aria-label="Proposal status">{statusOptions.map((status) => <Button key={status} variant={statusFilter === status ? "primary" : "secondary"} aria-pressed={statusFilter === status} onClick={() => setStatusFilter(status)}>{status[0].toUpperCase() + status.slice(1)}</Button>)}</div>
      </CardHeader>
      <CardBody className="space-y-4">
        {feedback && <ActionFeedback error={feedback.error}>{feedback.message}</ActionFeedback>}
        {loading ? <ActionFeedback>Loading proposals...</ActionFeedback> : loadError ? <ActionFeedback error onRetry={loadProposals}>Could not load proposals: {loadError}</ActionFeedback> : proposals.length === 0 ? <p className="py-8 text-center text-ink-secondary">No {statusFilter === "all" ? "" : `${statusFilter} `}proposals.</p> : (
          <Table className="min-w-[900px]" aria-label="Pricing proposals">
            <THead><TR><TH>Config key</TH><TH>Change</TH><TH align="center">% change</TH><TH>Source</TH><TH>Status</TH><TH>Created</TH><TH align="right">Actions</TH></TR></THead>
            <TBody>{proposals.map((proposal) => <TR key={proposal.id} className="cursor-pointer" onClick={() => openProposal(proposal)}>
              <TD nums className="font-medium">{proposal.config_key}</TD><TD nums><span className="text-ink-secondary">{formatValue(proposal.current_value)}</span> → <span className="font-medium">{formatValue(proposal.proposed_value)}</span></TD><TD align="center"><PercentBadge value={proposal.pct_change} /></TD><TD>{proposal.trigger_source || "—"}</TD><TD><StatusBadge status={proposal.status} /></TD><TD nums>{formatDate(proposal.created_at)}</TD><TD align="right">{proposal.status === "pending" && <Button size="sm" onClick={(event) => { event.stopPropagation(); openProposal(proposal); }}>Review</Button>}</TD>
            </TR>)}</TBody>
          </Table>
        )}
      </CardBody>
      <Dialog open={Boolean(selected)} onClose={submitting ? undefined : () => setSelected(null)} size="md">
        {selected && <>
          <DialogHeader><DialogTitle>Proposal #{selected.id}</DialogTitle><StatusBadge status={selected.status} /></DialogHeader>
          <DialogBody className="space-y-4">
            <dl className="grid grid-cols-[130px_minmax(0,1fr)] gap-x-3 gap-y-2 text-ui-body">
              <dt className="text-ink-secondary">Config key</dt><dd className="break-words u-nums">{selected.config_key}</dd>
              <dt className="text-ink-secondary">Current</dt><dd className="break-words u-nums">{formatValue(selected.current_value)}</dd>
              <dt className="text-ink-secondary">Proposed</dt><dd className="break-words font-medium u-nums">{formatValue(selected.proposed_value)}</dd>
              <dt className="text-ink-secondary">% change</dt><dd><PercentBadge value={selected.pct_change} />{selected.pct_change == null && "—"}</dd>
              <dt className="text-ink-secondary">Source</dt><dd>{selected.trigger_source || "—"}</dd>
              <dt className="text-ink-secondary">Created</dt><dd className="u-nums">{formatDate(selected.created_at)}</dd>
              {selected.reviewed_at && <><dt className="text-ink-secondary">Reviewed</dt><dd>{formatDate(selected.reviewed_at)} by tech {selected.reviewed_by}</dd></>}
            </dl>
            {selected.evidence && <JsonBlock title="Evidence" value={selected.evidence} />}
            {selected.price_impact && <JsonBlock title="Price impact" value={selected.price_impact} />}
            <Textarea aria-label="Review notes" value={reviewNotes} onChange={(event) => setReviewNotes(event.target.value)} disabled={selected.status !== "pending" || submitting} placeholder="Optional notes captured with approval/rejection (included in changelog rationale on approve)" rows={4} />
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setSelected(null)} disabled={submitting}>Close</Button>
            {selected.status === "pending" && canEditPricing() && <>
              <Button variant="danger" loading={submitting} onClick={() => { if (window.confirm(`Reject proposal #${selected.id}? This cannot be undone.`)) submitAction("reject"); }}>Reject</Button>
              <Button loading={submitting} onClick={() => { if (window.confirm(`Approve proposal #${selected.id}?\n\nThis will:\n• UPDATE pricing_config (${selected.config_key})\n• INSERT pricing_changelog entry\n• Bust engine caches (takes effect immediately)`)) submitAction("approve"); }}>{submitting ? "Working..." : "Approve"}</Button>
            </>}
          </DialogFooter>
        </>}
      </Dialog>
    </Card>
  );
}

function EditCell({ value, disabled, locked, onSave }) {
  const [draft, setDraft] = useState(null); // the typed text, or null while closed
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

function ConfigCard({ config, locked, onSave, draft, onDraft }) {
  const data = config.data;
  const [expanded, setExpanded] = useState(false);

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
      <button type="button" onClick={() => setExpanded(!expanded)} className="flex min-h-11 flex-1 items-center gap-2 text-left text-ui-body font-medium text-zinc-900 u-focus-ring" aria-expanded={expanded}>{expanded ? <ChevronDown size={17} aria-hidden /> : <ChevronRight size={17} aria-hidden />}{config.name}</button>
      {expanded && canEditPricing() && <Button variant="secondary" size="sm" disabled={locked} onClick={() => onDraft(draft ? null : { text: JSON.stringify(data, null, 2), from: data })}>{draft ? "Structured" : "Raw JSON"}</Button>}
    </CardHeader>
    {expanded && <CardBody className="space-y-3">{draft ? <><Textarea aria-label="Configuration JSON" value={draft.text} disabled={locked} onChange={(event) => onDraft({ ...draft, text: event.target.value })} rows={Math.min(20, draft.text.split("\n").length + 1)} className="u-nums" /><div className="flex gap-2"><Button onClick={handleRawSave} loading={locked}>Save</Button><Button variant="secondary" disabled={locked} onClick={() => onDraft(null)}>Cancel</Button></div></> : isObject ? Object.entries(data).map(([key, value]) => renderValue(key, value)) : Array.isArray(data) ? renderArray(data) : <pre className="overflow-auto rounded-md bg-zinc-50 p-3 text-ui-body text-zinc-700 u-nums">{JSON.stringify(data, null, 2)}</pre>}</CardBody>}
  </Card>;
}

function LawnBracketsTab({ read, save, locked }) {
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
  useEffect(() => { read(readBrackets); }, [read, readBrackets]);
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

function DiscountRulesTab({ read, save, locked }) {
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const readRules = useCallback(() => af("/admin/pricing-config/discount-rules")
    .then((data) => { setRules(data.rules || []); setLoadError(""); })
    .catch((nextError) => setLoadError(nextError.message))
    .finally(() => setLoading(false)), []);
  useEffect(() => { read(readRules); }, [read, readRules]);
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

function ProductsTab() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const adminViewer = canEditPricing();
  const loadProducts = useCallback(() => {
    setLoading(true);
    af("/admin/inventory?limit=200")
      .then((data) => { setProducts(data.products || []); setLoadError(""); })
      .catch((error) => setLoadError(error.message))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { loadProducts(); }, [loadProducts]);
  if (loading) return <ActionFeedback>Loading products...</ActionFeedback>;
  if (loadError) return <ActionFeedback error onRetry={loadProducts}>Could not load products: {loadError}</ActionFeedback>;
  // The inventory API strips owner-only cost fields for non-admins, so there is nothing to price.
  const pricedProducts = products.filter((product) => Number(product.bestPrice) > 0).sort((a, b) => (a.category || "").localeCompare(b.category || ""));
  return <Card><CardHeader><CardTitle className="text-16">Product cost reference</CardTitle><p className="mt-1 text-ui-body text-ink-secondary">{adminViewer ? `${products.length} products loaded. Full catalog available under Inventory tab.` : "Product costs are visible to admins only."}</p></CardHeader>{adminViewer && <CardBody><Table className="min-w-[760px]" aria-label="Product cost reference"><THead><TR><TH>Product</TH><TH>Category</TH><TH>Active ingredient</TH><TH align="right">Best price</TH><TH align="right">Unit cost</TH></TR></THead><TBody>{pricedProducts.map((product) => <TR key={product.id}><TD className="font-medium">{product.name}</TD><TD>{product.category}</TD><TD className="max-w-[220px] truncate text-ink-secondary" title={product.activeIngredient || ""}>{product.activeIngredient || "—"}</TD><TD align="right" nums>${Number(product.bestPrice).toFixed(2)}</TD><TD align="right" nums>{formatUnitCost(product.costPerUnit, product.costUnit)}</TD></TR>)}</TBody></Table></CardBody>}</Card>;
}

function AuditLog() {
  const [logs, setLogs] = useState([]);
  const [loadError, setLoadError] = useState("");
  const loadLogs = useCallback(() => {
    af("/admin/pricing-config/audit-log?limit=30")
      .then((data) => { setLogs(data.logs || []); setLoadError(""); })
      .catch((error) => setLoadError(error.message));
  }, []);
  useEffect(() => { loadLogs(); }, [loadLogs]);
  if (loadError) return <ActionFeedback error onRetry={loadLogs}>Could not load recent changes: {loadError}</ActionFeedback>;
  if (logs.length === 0) return null;
  return <Card><CardHeader><CardTitle className="text-16">Recent changes</CardTitle></CardHeader><CardBody className="divide-y divide-zinc-200">{logs.map((log, index) => <div key={`${log.config_key}-${log.changed_at}-${index}`} className="py-2 text-ui-body text-ink-secondary"><span className="font-medium text-zinc-900 u-nums">{log.config_key}</span> changed by <span className="text-zinc-900">{log.changed_by || "admin"}</span> — <span className="u-nums">{formatDate(log.changed_at, true)}</span>{log.reason && <span> ({log.reason})</span>}</div>)}</CardBody></Card>;
}

// While prices are being read or saved every price box is locked. So a save always
// starts from what the screen shows, is sent at once, and two edits never race. A failed
// save shows above the settings: its card can be closed when the server answers.
function useSaves() {
  const [running, setRunning] = useState(0);
  const [failures, setFailures] = useState({});
  const last = useRef(Promise.resolve());
  const track = useCallback((request) => {
    setRunning((count) => count + 1);
    last.current = request.finally(() => setRunning((count) => count - 1));
    return last.current;
  }, []);
  // A read waits for the request before it: it must not bring back a price from before a save.
  const read = useCallback((task) => track(last.current.then(task)), [track]);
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
  return text && <div ref={box}>{failures.map((failure) => <ActionFeedback key={failure} error>{failure}</ActionFeedback>)}</div>;
}

// A save replaces a whole setting, so one built on an older copy would put an old value
// back. Each save names the copy it started from, and the server refuses any other.
function usePriceSettings({ read, save }) {
  const [configs, setConfigs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const loadConfigs = useCallback(() => read(() => af("/admin/pricing-config")
    .then((data) => { setConfigs(data.configs || []); setLoadError(""); })
    .catch((error) => setLoadError(error.message))
    .finally(() => setLoading(false))), [read]);

  // A box starts from what the screen shows. Text replaces the whole setting, so it
  // comes with the copy it was made from (`textFrom`).
  const saveData = (config, change, textFrom) => save(config.config_key, config.name, async () => {
    const expected = textFrom === undefined ? config.data : textFrom; // text can start from an empty setting
    const showStored = (stored) => setConfigs((all) => all.map((item) => item.config_key === config.config_key ? { ...item, data: stored } : item));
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

// These categories bring their own page; the others list price settings.
const OWN_PAGE = { products: ProductsTab, proposals: ProposalsTab, changelog: ChangelogTab };

export default function PricingLogicPanel() {
  const [activeTab, setActiveTab] = useState("global");
  const { failures, clearFailures, ...saves } = useSaves();
  const { configs, loading, loadError, loadConfigs, retry, saveData } = usePriceSettings(saves);
  // Text edits that are not saved yet, each with the copy it was made from. They stay
  // when another category opens.
  const [drafts, setDrafts] = useState({});
  // Opening a category reads the prices again: a rule saved under WaveGuard can
  // change a Rodent setting, and prices also change outside this page.
  useEffect(() => { loadConfigs(); }, [loadConfigs, activeTab]);
  const openTab = (key) => { clearFailures(); setActiveTab(key); };
  const filteredConfigs = configs.filter((config) => config.category === activeTab);
  const OwnPage = OWN_PAGE[activeTab];
  const sectionLabel = TABS.find((tab) => tab.key === activeTab)?.label || activeTab;
  return <div className="space-y-5 text-ui-body text-ink-primary">
    <SaveFailures failures={failures} />
    <div className="flex flex-wrap gap-2" aria-label="Pricing configuration category">{TABS.map((tab) => <Button key={tab.key} variant={activeTab === tab.key ? "primary" : "secondary"} aria-pressed={activeTab === tab.key} onClick={() => openTab(tab.key)}>{tab.label}</Button>)}</div>
    {loading ? <ActionFeedback className="min-h-20">Loading pricing configuration...</ActionFeedback> : <>
      {loadError && !OwnPage && <ActionFeedback error onRetry={retry}>Could not load pricing configuration: {loadError}</ActionFeedback>}
      {activeTab === "lawn" && <LawnBracketsTab {...saves} />}
      {activeTab === "waveguard" && <DiscountRulesTab {...saves} />}
      {OwnPage && <OwnPage />}
      {!OwnPage && filteredConfigs.length > 0 && <div className="space-y-3"><h2 className="text-18 font-medium text-zinc-900">{activeTab === "waveguard" ? "Tier configuration" : activeTab === "lawn" ? "Lawn pricing config" : `${sectionLabel} configuration`}</h2>{filteredConfigs.map((config) => <ConfigCard key={config.config_key} config={config} locked={saves.locked} onSave={saveData} draft={drafts[config.config_key]} onDraft={(draft) => setDrafts((all) => ({ ...all, [config.config_key]: draft }))} />)}</div>}
      {!OwnPage && !loadError && filteredConfigs.length === 0 && activeTab !== "lawn" && activeTab !== "waveguard" && <ActionFeedback>No configuration data for this category yet. Run the pricing_config migration to seed data.</ActionFeedback>}
      {["global", "waveguard", "lawn"].includes(activeTab) && <AuditLog />}
    </>}
  </div>;
}
