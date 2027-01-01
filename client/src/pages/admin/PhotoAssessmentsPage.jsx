import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
/**
 * Photo Assessments — admin surface for the lawn-assessment + pest-identifier
 * lead magnets (/admin/lawn-assessments), plus admin-run tree & shrub
 * assessments (no public funnel, no customer report page yet).
 *
 * One list over all three assessment types with a chart of each
 * public funnel (checked → unlocked → viewed → booked), a detail sheet (customer report
 * preview + tech treatment view + photos), manual send-report, lead/customer
 * linking, and admin-created assessments (phone prospects / existing
 * customers — no public funnel involved).
 *
 * Tier 1 V2 surface — components/ui + Tailwind zinc.
 */

import { useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { Plus } from "lucide-react";
import {
  ActionFeedback,
  Button,
  Badge,
  Card,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  SearchInput,
  Select,
  Textarea,
} from "../../components/ui";
import ChartsTab from "../../components/dashboard/ChartsTab";
import { assessmentSlides } from "./assessment-slides";
import { adminFetch } from "../../lib/adminFetch";
import { formatPhone } from "../../lib/formatPhone";
import { etDateString } from "../../lib/timezone";
import useCustomerSuggestions from "../../hooks/useCustomerSuggestions";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import MobileListFilters from "../../components/admin/MobileListFilters";
import MoreMatches from "../../components/admin/MoreMatches";
import PhotoAssessmentDetailSheet from "./PhotoAssessmentDetailSheet";
import { LawnFacts } from "./PhotoAssessmentCardFields";
import { holdReloadWhileSending } from "../../lib/reloadHolds";
import { requestReason } from "../../lib/requestReason";

const TYPE_LABELS = { lawn: "Lawn", pest: "Pest ID", tree_shrub: "Tree & Shrub" };
// Deep-linkable types (?open=<type>:<id>) — a Set, so a prototype key like
// "toString" never counts as a type.
const ASSESSMENT_TYPES = new Set(Object.keys(TYPE_LABELS));

const dateTimeET = (v) =>
  v
    ? new Date(v).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      })
    : "—";

// Funnel stage, deepest rung first. Viewed outranks sent: the public claim
// path stamps last_sent_at when it mints the link, so a claimed-then-viewed
// row must read "Viewed", not stay stuck at "Report sent". "Link released"
// catches Get-link rows (status flips to sent at mint, but last_sent_at /
// claimed_at stay null because nothing was emailed or claimed) — the report
// URL is live, so they must not read as an unreleased teaser.
// Below the timestamp rungs the stage comes from data, not more branches:
// a status with its own stage first, then the type's resting stage — a
// type with no public funnel or report page (tree & shrub) rests at
// "Analyzed", never "Teaser only" — then the funnel teaser.
const STATUS_STAGES = {
  sent: { key: "link_released", label: "Link released" },
  archived: { key: "archived", label: "Archived" },
};
const NO_FUNNEL_STAGES = {
  tree_shrub: { key: "analyzed", label: "Analyzed" },
};
const TEASER_STAGE = { key: "teaser", label: "Teaser only" };

export function stageOf(row) {
  if (row.report_first_viewed_at) return { key: "viewed", label: "Viewed" };
  if (row.last_sent_at) return { key: "sent", label: "Report sent" };
  if (row.claimed_at) return { key: "unlocked", label: "Unlocked" };
  return STATUS_STAGES[row.status] ?? NO_FUNNEL_STAGES[row.type] ?? TEASER_STAGE;
}

// Who it is, or the best name the row has: a website visitor who never unlocked left no contact.
// A name that stands in for the contact is not repeated in the facts under it.
function prospectRow(row) {
  const type = TYPE_LABELS[row.type];
  const result = [row.headline, row.type === "pest" && row.urgency].filter(Boolean).join(" · ");
  const contact = [row.contact?.first_name, row.contact?.last_name].filter(Boolean).join(" ")
    || formatPhone(row.contact?.phone) || row.contact?.email;
  if (contact) return { name: contact, facts: [type, result] };
  return result ? { name: result, facts: [type] } : { name: type, facts: [] };
}

// One prospect: a tap opens the sheet, which holds the source and what it is linked to.
function ProspectRow({ row, onOpen }) {
  const stage = stageOf(row);
  const { name, facts } = prospectRow(row);
  return (
    <li className="border-t border-zinc-200 first:border-t-0">
      <button
        type="button"
        className="u-focus-ring flex min-h-[64px] w-full items-start justify-between gap-3 border-0 bg-transparent px-4 py-3 text-left hover:bg-zinc-50"
        onClick={() => onOpen({ type: row.type, id: row.id })}
      >
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="block text-16 font-medium text-zinc-900">{name}</span>
          <span className="flex flex-wrap gap-x-3 text-14 text-ink-secondary">
            {facts.filter(Boolean).map((fact) => <span key={fact}>{fact}</span>)}
            <span className="u-nums">{dateTimeET(row.created_at)}</span>
          </span>
        </span>
        <Badge className="shrink-0" tone={stage.key === "sent" ? "strong" : "neutral"}>{stage.label}</Badge>
      </button>
    </li>
  );
}

// The rows, or an empty list. While they load, the card is already there at the height of five rows, so nothing jumps.
// A list that never loaded says nothing: the red line above it does.
function ProspectList({ rows, loading, failed, filtered, onOpen }) {
  const empty = !loading && rows.length === 0;
  if (empty && failed) return null;
  if (empty) return <Card className="p-4 text-ink-secondary">{filtered ? "No matches" : "No assessments yet"}</Card>;
  return (
    <Card className="overflow-hidden" aria-busy={loading}>
      {loading ? <div className="min-h-[380px] p-4 text-ink-secondary">Loading…</div> : (
        <ul aria-label="Prospects" className="m-0 list-none p-0">
          {rows.map((row) => <ProspectRow key={`${row.type}-${row.id}`} row={row} onOpen={onOpen} />)}
        </ul>
      )}
    </Card>
  );
}

function ProspectFilters({ type, onType, status, onStatus }) {
  return (
    <MobileListFilters
      className="mb-3"
      searchLabel="Prospects"
      activeFilterCount={[type, status].filter((value) => value !== "all").length}
      onClearFilters={() => { onType("all"); onStatus("all"); }}
    >
      <Field label="Type">
        <Select value={type} onChange={(e) => onType(e.target.value)}>
          <option value="all">All</option>
          <option value="lawn">Lawn</option>
          <option value="pest">Pest</option>
          <option value="tree_shrub">Tree &amp; Shrub</option>
        </Select>
      </Field>
      <Field label="Status">
        <Select value={status} onChange={(e) => onStatus(e.target.value)}>
          <option value="all">All</option>
          <option value="analyzed">Analyzed</option>
          <option value="sent">Sent</option>
          <option value="archived">Archived</option>
        </Select>
      </Field>
    </MobileListFilters>
  );
}

// Downscale to ≤1600px JPEG before upload — same payload contract as the
// public funnel client (keeps admin uploads under the server's size cap).
async function fileToResizedBase64(file) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Could not read image"));
    el.src = dataUrl;
  });
  const MAX = 1600;
  const scale = Math.min(1, MAX / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  const jpeg = canvas.toDataURL("image/jpeg", 0.85);
  return { data: jpeg.split(",")[1], mimeType: "image/jpeg" };
}

const customerName = (c) => [c.firstName, c.lastName].filter(Boolean).join(" ") || c.companyName || "Customer";
const customerDetail = (c) => [formatPhone(c.phone) || c.email, c.address || c.city].filter(Boolean).join(" · ");
const LABEL = "block text-[14px] font-medium text-zinc-500 mb-1";

// Who the assessment is for. Picking an existing customer ties the assessment
// to their record from the start, and the server uses the customer's own
// contact details. Otherwise the contact is typed in for a prospect.
function AssessmentContact({ customer, onCustomer, contact, onContact }) {
  const [query, setQuery] = useState("");
  const { results, failed, paging } = useCustomerSuggestions(query, !customer);
  const field = (key) => ({ value: contact[key], onChange: (e) => onContact((c) => ({ ...c, [key]: e.target.value })) });

  if (customer) {
    return (
      <div>
        <label className={LABEL}>Customer</label>
        <div className="flex items-center justify-between gap-2 rounded-[14px] border border-hairline border-zinc-200 px-3 py-2">
          <div className="min-w-0 text-[14px]">
            <div className="text-zinc-900 break-words">{customerName(customer)}</div>
            <div className="text-zinc-500 break-words">{customerDetail(customer)}</div>
          </div>
          <Button variant="ghost" size="sm" className="shrink-0" onClick={() => onCustomer(null)}>Change</Button>
        </div>
      </div>
    );
  }
  return (
    <>
      <div>
        <label className={LABEL}>Existing customer</label>
        <SearchInput aria-label="Search customers by name, phone, email…" value={query} onChange={(e) => setQuery(e.target.value)} />
        {failed ? <div role="status" className="mt-1 text-[14px] text-zinc-500">Couldn&rsquo;t search customers. Try again.</div> : null}
        {results.length ? (
          <div className="mt-2 max-h-60 overflow-y-auto border border-hairline border-zinc-200 rounded-[14px] divide-y divide-zinc-100">
            {renderWithDidYouMean(results, (r) => (
              <button key={r.id} type="button" onClick={() => onCustomer(r)} className="w-full min-h-[44px] text-left px-3 py-2.5 text-[14px] text-zinc-900 hover:bg-zinc-50">
                {customerName(r)}
                <span className="text-zinc-500"> {customerDetail(r)}</span>
              </button>
            ))}
            <MoreMatches {...paging} />
          </div>
        ) : null}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Input placeholder="First name" {...field("first_name")} />
        <Input placeholder="Last name" {...field("last_name")} />
        <Input placeholder="Email" type="email" {...field("email")} />
        <Input placeholder="Phone" type="tel" {...field("phone")} />
      </div>
    </>
  );
}

// How much of the lawn the saved sod record covers, in words. A date typed here
// records no coverage, so nothing is said about it.
const sodCoverage = (record) => (record.sod_covers === "part"
  ? `part of the lawn${record.sod_area ? ` (${record.sod_area})` : ""}`
  : "the whole lawn");

// When new sod went down, for a lawn assessment. A picked customer's saved
// record fills the box; staff can change or clear it for this assessment, and
// the customer's record is never written from here. `value` null = staff have
// not answered and nothing is on file, so the server reads the record itself.
function SodLaidOn({ customerId, value, onChange }) {
  const [saved, setSaved] = useState(null);
  useEffect(() => {
    setSaved(null);
    if (!customerId) return undefined;
    let current = true;
    adminFetch(`/admin/customers/${customerId}/new-sod`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const record = data?.newSod?.record;
        if (!current || !record?.sod_laid_on) return;
        const day = String(record.sod_laid_on).slice(0, 10);
        setSaved({ day, covers: sodCoverage(record) });
        onChange((typed) => typed ?? day);
      })
      .catch(() => { /* the server reads the record when the box was not answered */ });
    return () => { current = false; };
  }, [customerId, onChange]);

  const help = saved && saved.day === value
    ? `From this customer's record: ${saved.covers}. Clear the date if these photos show a different lawn.`
    : "Leave blank if the lawn has no new sod.";
  return (
    <Field label="Sod laid on (optional)" help={help}>
      <Input type="date" max={etDateString()} value={value || ""} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

const NOTE_COPY = {
  lawn: { label: "What should we know? (optional)", help: "The customer never sees this. The analysis uses it: recent treatments, watering, what they are seeing." },
  other: { label: "Notes (optional)", help: "For staff only. The analysis does not read this." },
};

// What staff already know. Only a lawn analysis reads it.
function StaffNote({ type, value, onChange }) {
  const copy = type === "lawn" ? NOTE_COPY.lawn : NOTE_COPY.other;
  return (
    <Field label={copy.label} help={copy.help}>
      <Textarea rows={3} maxLength={500} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function PhotosField({ files, max, onFiles }) {
  return (
    <div>
      <label className="block text-[14px] font-medium text-zinc-500 mb-1">Photos (1–{max})</label>
      <input
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => onFiles(Array.from(e.target.files || []).slice(0, max))}
        className="block w-full text-[14px] text-zinc-700 file:mr-3 file:min-h-[44px] file:rounded-[10px] file:border file:border-[var(--border-strong)] file:bg-[var(--surface-primary)] file:px-3 file:py-1.5 file:text-[14px] file:font-medium file:text-[var(--text-primary)]"
      />
      {files.length ? <div className="mt-1 text-[14px] text-zinc-500">{files.length} photo{files.length > 1 ? "s" : ""} selected</div> : null}
    </div>
  );
}

function NewAssessmentDialog({ open, onClose, onCreated, gates }) {
  const [type, setType] = useState("lawn");
  const [files, setFiles] = useState([]);
  const [customer, setCustomer] = useState(null);
  const [contact, setContact] = useState({ first_name: "", last_name: "", email: "", phone: "" });
  const [note, setNote] = useState("");
  const [sodLaidOn, setSodLaidOn] = useState(null);
  const [lawnFacts, setLawnFacts] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (open) {
      setType("lawn");
      setFiles([]);
      setCustomer(null);
      setContact({ first_name: "", last_name: "", email: "", phone: "" });
      setNote("");
      setSodLaidOn(null);
      setLawnFacts({});
      setError("");
      setBusy(false);
    }
  }, [open]);

  const isLawn = type === "lawn";
  // GATE_LAWN_ASSESSMENT_CARDS: a lawn assessment then asks what staff know and takes a sixth photo.
  const asksFacts = isLawn && gates?.photo_cards === true;
  const maxPhotos = asksFacts ? 6 : 5;
  // The sod date and the lawn facts belong to one lawn: leaving a picked customer starts them over.
  const pickCustomer = (next) => { if (customer) { setSodLaidOn(null); setLawnFacts({}); } setCustomer(next); };

  const runAnalysis = async () => {
    if (busy) return;
    if (!files.length) { setError("Add at least one photo."); return; }
    setBusy(true);
    setError("");
    try {
      const photos = await Promise.all(files.slice(0, maxPhotos).map(fileToResizedBase64));
      const r = await adminFetch(`/admin/photo-assessments/${type}`, {
        method: "POST",
        // A picked customer goes by id: the server reads their contact details itself.
        body: { photos, note: note.trim() || undefined, ...(isLawn && sodLaidOn !== null ? { sod_laid_on: sodLaidOn } : {}), ...(asksFacts ? { lawn_facts: lawnFacts } : {}), ...(customer ? { customer_id: customer.id } : { contact }) },
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `Create failed (${r.status})`);
      onCreated(data.id, type);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  // Run analysis resizes the photos before its request starts, so no save is
  // open yet: the send holds an out-of-date tab's reload until it settles
  // (lib/reloadHolds.js).
  const submit = () => holdReloadWhileSending("photo-assessment", runAnalysis);

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose}>
      <DialogHeader onClose={busy ? undefined : onClose}>
        <DialogTitle>New assessment</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <div>
          <label className="block text-[14px] font-medium text-zinc-500 mb-1">Type</label>
          <Select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="lawn">Lawn assessment</option>
            <option value="pest">Pest identification</option>
            <option value="tree_shrub">Tree &amp; shrub assessment</option>
          </Select>
        </div>
        <PhotosField files={files} max={maxPhotos} onFiles={setFiles} />
        <AssessmentContact customer={customer} onCustomer={pickCustomer} contact={contact} onContact={setContact} />
        {isLawn ? <SodLaidOn customerId={customer?.id} value={sodLaidOn} onChange={setSodLaidOn} /> : null}
        {asksFacts ? <LawnFacts value={lawnFacts} onChange={setLawnFacts} /> : null}
        <StaffNote type={type} value={note} onChange={setNote} />
        {error ? <div className="text-[14px] text-alert-fg">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button onClick={submit} disabled={busy}>{busy ? "Analyzing…" : "Run analysis"}</Button>
      </DialogFooter>
    </Dialog>
  );
}

// `embedded` — rendered as the "Lead Magnets" tab inside AssessmentsHubPage:
// the hub owns the page header + padding, so skip our own h1/padding and keep
// the functional row (subtitle, gate badges). With `onSecondaryNav` the hub
// header also owns the Add Assessment button (same spot + look as Schedule's
// Add Appointment); standalone keeps the inline button.
export default function PhotoAssessmentsPage({ embedded = false, onSecondaryNav }) {
  const [{ assessments, gates, filters }, setList] = useState({ assessments: [] });
  const [loading, setLoading] = useState(true);
  const [typeTab, setTypeTab] = useState("all");
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState(null); // { type, id }
  const [showNew, setShowNew] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [searchParams, setSearchParams] = useSearchParams();

  // Deep link from the Communications "Analyze photos" flow:
  // ?open=<type>:<id> opens the detail sheet straight to that row (the
  // sheet fetches by type/id itself — no need to wait for the list load).
  // Runs once on mount; the param is stripped right after so a manual
  // sheet-close or a later navigation doesn't reopen it.
  useEffect(() => {
    const openParam = searchParams.get("open");
    if (!openParam) return;
    const [openType, openId] = openParam.split(":");
    if (ASSESSMENT_TYPES.has(openType) && openId) {
      setSelected({ type: openType, id: openId });
    }
    const next = new URLSearchParams(searchParams);
    next.delete("open");
    setSearchParams(next, { replace: true });
    // Deliberately run once on mount only — searchParams/setSearchParams are
    // left out of the deps so a later navigation never reopens the sheet.
  }, []);

  const params = new URLSearchParams({ type: typeTab, status }).toString();
  const loadSeq = useRef(0);
  const overlayOpen = useRef(false);
  overlayOpen.current = Boolean(selected || showNew);
  const load = useCallback(async ({ background = false } = {}) => {
    const seq = ++loadSeq.current;
    if (!background) setLoading(true);
    try {
      const listRes = await adminFetch(`/admin/photo-assessments?${params}`);
      const list = await listRes.json?.().catch(() => null);
      if (!listRes.ok || !list) throw new Error(requestReason(list?.error, listRes.status));
      if (seq !== loadSeq.current || (background && overlayOpen.current)) return;
      setLoadError("");
      setList({ assessments: list.assessments || [], gates: list.gates, filters: params });
    } catch (err) {
      if (seq === loadSeq.current) setLoadError(err.message);
    } finally {
      // The winning read also finishes any foreground load it superseded.
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [params]);

  useEffect(() => { load(); return () => { loadSeq.current += 1; }; }, [load]);
  useVisiblePageRefresh(() => load({ background: true }), {
    intervalMs: 60000, enabled: !loading && !selected && !showNew,
  });

  const hubOwnsHeader = embedded && Boolean(onSecondaryNav);
  useEffect(() => {
    if (!hubOwnsHeader) return undefined;
    onSecondaryNav({
      actions: [
        { key: "new-assessment", label: "Assessment", "aria-label": "Add Assessment", icon: Plus, onClick: () => setShowNew(true) },
      ],
    });
    return () => onSecondaryNav(null);
  }, [hubOwnsHeader, onSecondaryNav]);

  return (
    <div className={embedded ? "max-w-[1200px] min-w-0" : "p-4 md:p-6 max-w-[1200px] min-w-0"}>
      {!hubOwnsHeader && (
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          {!embedded && <h1 className="text-[22px] leading-7 font-semibold text-zinc-900">Photo assessments</h1>}
          <Button aria-label="New assessment" onClick={() => setShowNew(true)}>+ Assessment</Button>
        </div>
      )}

      <div className="mb-4"><ChartsTab path="/admin/photo-assessments/charts" usual="30d" slides={assessmentSlides} /></div>

      <ProspectFilters type={typeTab} onType={setTypeTab} status={status} onStatus={setStatus} />

      {loadError && (
        <ActionFeedback error onRetry={() => load()} className="mb-3">Could not load assessments. {loadError}</ActionFeedback>
      )}

      {/* Rows read for other filters never stand in for the ones asked for. */}
      <ProspectList
        rows={filters === params ? assessments : []}
        loading={loading}
        failed={Boolean(loadError)}
        filtered={typeTab !== "all" || status !== "all"}
        onOpen={setSelected}
      />

      {/* Keyed by row so each open is a fresh sheet: a slow read for A that
          lands after the operator closed A and opened B can never pair A's
          contact, email or report link with B's send and link actions. */}
      <PhotoAssessmentDetailSheet
        key={selected ? `${selected.type}:${selected.id}` : "closed"}
        open={!!selected}
        type={selected?.type}
        id={selected?.id}
        onClose={() => setSelected(null)}
        onChanged={load}
      />

      <NewAssessmentDialog
        open={showNew} gates={gates}
        onClose={() => setShowNew(false)}
        onCreated={(id, type) => {
          setShowNew(false);
          setSelected({ type, id });
          load();
        }}
      />
    </div>
  );
}
