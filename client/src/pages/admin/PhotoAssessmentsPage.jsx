import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
/**
 * Photo Assessments — admin surface for the lawn-assessment + pest-identifier
 * lead magnets (/admin/lawn-assessments), plus admin-run tree & shrub
 * assessments (no public funnel, no customer report page yet).
 *
 * One list over all three assessment types with per-stage funnel tiles
 * (analyzed → unlocked → viewed → booked), a detail sheet (customer report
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
  Button,
  Badge,
  Card,
  CardBody,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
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
  Tabs,
  TabList,
  Tab,
} from "../../components/ui";
import { BarRow, fmtInt } from "../../components/dashboard/chartPrimitives";
import { adminFetch } from "../../lib/adminFetch";
import { formatPhone } from "../../lib/formatPhone";
import { etDateString } from "../../lib/timezone";
import useCustomerSuggestions from "../../hooks/useCustomerSuggestions";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import PhotoAssessmentDetailSheet from "./PhotoAssessmentDetailSheet";
import { LawnFacts } from "./PhotoAssessmentCardFields";
import { holdReloadWhileSending } from "../../lib/reloadHolds";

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

const SOURCE_LABELS = { public_funnel: "Public funnel", admin: "Admin", tech: "Tech", auto_triage: "Photo triage", visit: "Visit" };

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

const FUNNEL_STAGES = [
  ["Analyzed", "analyzed"],
  ["Unlocked", "claimed"],
  ["Viewed", "viewed"],
  ["Leads", "leads"],
  ["Booked", "booked"],
];

// Lead-magnet funnels only — tree & shrub has no public funnel, so it has
// no tile (the server still reports its admin_created count). Every bar is a
// share of the photos analyzed, so the drop at each step shows.
function FunnelTiles({ funnel }) {
  if (!funnel) return null;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
      {["lawn", "pest"].map((type) => {
        const counts = funnel[type] || {};
        const share = (key) => (counts.analyzed ? Math.round(((counts[key] || 0) / counts.analyzed) * 100) : 0);
        return (
          <Card key={type}>
            <CardBody className="py-3">
              <div className="text-[14px] font-medium text-zinc-500">
                {TYPE_LABELS[type]}, {funnel.days ? `last ${funnel.days} days` : "all time"}
              </div>
              <ul className="m-0 mt-2 list-none space-y-2 p-0">
                {FUNNEL_STAGES.map(([label, key]) => (
                  <BarRow as="li" key={key} label={label} share={share(key)}
                    value={key === "analyzed" || !counts[key] ? fmtInt(counts[key]) : `${fmtInt(counts[key])} · ${share(key)}%`} />
                ))}
              </ul>
            </CardBody>
          </Card>
        );
      })}
    </div>
  );
}

const customerName = (c) => [c.firstName, c.lastName].filter(Boolean).join(" ") || c.companyName || "Customer";
const customerDetail = (c) => [formatPhone(c.phone) || c.email, c.address || c.city].filter(Boolean).join(" · ");
const LABEL = "block text-[14px] font-medium text-zinc-500 mb-1";

// Who the assessment is for. Picking an existing customer ties the assessment
// to their record from the start, and the server uses the customer's own
// contact details. Otherwise the contact is typed in for a prospect.
function AssessmentContact({ customer, onCustomer, contact, onContact }) {
  const [query, setQuery] = useState("");
  const { results, failed } = useCustomerSuggestions(query, !customer);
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
          <div className="mt-2 border border-hairline border-zinc-200 rounded-[14px] overflow-hidden divide-y divide-zinc-100">
            {renderWithDidYouMean(results, (r) => (
              <button key={r.id} type="button" onClick={() => onCustomer(r)} className="w-full min-h-[44px] text-left px-3 py-2.5 text-[14px] text-zinc-900 hover:bg-zinc-50">
                {customerName(r)}
                <span className="text-zinc-500"> {customerDetail(r)}</span>
              </button>
            ))}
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

function NewAssessmentDialog({ open, onClose, onCreated, photoCards }) {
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
  const asksFacts = isLawn && photoCards;
  const maxPhotos = asksFacts ? 6 : 5;
  // The sod date belongs to one lawn: leaving a picked customer starts it over.
  const pickCustomer = (next) => { if (customer) setSodLaidOn(null); setCustomer(next); };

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
      <DialogHeader>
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
  const [assessments, setAssessments] = useState([]);
  const [funnel, setFunnel] = useState(null);
  const [loading, setLoading] = useState(true);
  const [typeTab, setTypeTab] = useState("all");
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState(null); // { type, id }
  const [showNew, setShowNew] = useState(false);
  // GATE_LAWN_ASSESSMENT_CARDS, read with the list: a lawn assessment then asks what staff know and takes a sixth photo.
  const [photoCards, setPhotoCards] = useState(false);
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

  const loadSeq = useRef(0);
  const overlayOpen = useRef(false);
  overlayOpen.current = Boolean(selected || showNew);
  const load = useCallback(async ({ background = false } = {}) => {
    const seq = ++loadSeq.current;
    if (!background) setLoading(true);
    try {
      const params = new URLSearchParams({ type: typeTab, status });
      const [listRes, funnelRes] = await Promise.all([
        adminFetch(`/admin/photo-assessments?${params}`),
        adminFetch("/admin/photo-assessments/funnel?days=30"),
      ]);
      if (!listRes.ok) throw new Error(`List failed (${listRes.status})`);
      const list = await listRes.json();
      const nextFunnel = funnelRes.ok ? await funnelRes.json() : null;
      if (seq !== loadSeq.current || (background && overlayOpen.current)) return;
      setLoadError("");
      setAssessments(list.assessments || []);
      setPhotoCards(list.gates?.photo_cards === true);
      if (nextFunnel) setFunnel(nextFunnel);
    } catch (err) {
      if (seq === loadSeq.current) setLoadError(err.message);
    } finally {
      // The winning read also finishes any foreground load it superseded.
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [typeTab, status]);

  useEffect(() => { load(); return () => { loadSeq.current += 1; }; }, [load]);
  useVisiblePageRefresh(() => load({ background: true }), {
    intervalMs: 60000, enabled: !loading && !selected && !showNew,
  });

  const hubOwnsHeader = embedded && Boolean(onSecondaryNav);
  useEffect(() => {
    if (!hubOwnsHeader) return undefined;
    onSecondaryNav({
      actions: [
        { key: "new-assessment", label: "Add Assessment", icon: Plus, onClick: () => setShowNew(true) },
      ],
    });
    return () => onSecondaryNav(null);
  }, [hubOwnsHeader, onSecondaryNav]);

  return (
    <div className={embedded ? "max-w-[1200px] min-w-0" : "p-4 md:p-6 max-w-[1200px] min-w-0"}>
      {!hubOwnsHeader && (
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          {!embedded && <h1 className="text-[22px] leading-7 font-semibold text-zinc-900">Photo assessments</h1>}
          <Button onClick={() => setShowNew(true)}>New assessment</Button>
        </div>
      )}

      <FunnelTiles funnel={funnel} />

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-3">
        <Tabs value={typeTab} onValueChange={setTypeTab} className="min-w-0 max-w-full sm:flex-1">
          <TabList scrollable aria-label="Assessment type">
            <Tab value="all">All</Tab>
            <Tab value="lawn">Lawn</Tab>
            <Tab value="pest">Pest</Tab>
            <Tab value="tree_shrub">Tree &amp; Shrub</Tab>
          </TabList>
        </Tabs>
        <div className="w-full sm:w-44 shrink-0">
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Assessment status">
            <option value="all">All statuses</option>
            <option value="analyzed">Analyzed</option>
            <option value="sent">Sent</option>
            <option value="archived">Archived</option>
          </Select>
        </div>
      </div>

      {loadError ? <div className="text-[14px] text-alert-fg mb-3">{loadError} <Button variant="ghost" onClick={load}>Retry</Button></div> : null}

      <Card>
        <Table layout="records">
          <THead>
            <TR>
              <TH>Created</TH>
              <TH>Type</TH>
              <TH>Contact</TH>
              <TH>Result</TH>
              <TH>Stage</TH>
              <TH>Source</TH>
              <TH>Linked</TH>
            </TR>
          </THead>
          <TBody>
            {loading ? (
              <TR><TD colSpan={7} className="text-zinc-500">Loading…</TD></TR>
            ) : assessments.length === 0 ? (
              <TR><TD colSpan={7} className="text-zinc-500">No assessments yet</TD></TR>
            ) : assessments.map((row) => {
              const stage = stageOf(row);
              const name = [row.contact?.first_name, row.contact?.last_name].filter(Boolean).join(" ");
              return (
                <TR
                  key={`${row.type}-${row.id}`}
                  className="cursor-pointer hover:bg-zinc-50"
                  onClick={() => setSelected({ type: row.type, id: row.id })}
                >
                  <TD data-label="Created" className="whitespace-nowrap tabular-nums">{dateTimeET(row.created_at)}</TD>
                  <TD data-label="Type">{TYPE_LABELS[row.type]}</TD>
                  <TD data-label="Contact">{name || <span className="text-zinc-500">No contact yet</span>}</TD>
                  <TD data-label="Result">{row.headline}{row.type === "pest" && row.urgency ? <span className="text-zinc-500"> · {row.urgency}</span> : null}</TD>
                  <TD data-label="Stage"><Badge tone={stage.key === "sent" ? "strong" : "neutral"}>{stage.label}</Badge></TD>
                  <TD data-label="Source" className="text-zinc-500">{SOURCE_LABELS[row.source] || row.source}</TD>
                  <TD data-label="Linked" className="text-zinc-500">
                    {[row.lead_id ? "Lead" : null, row.customer_id ? "Customer" : null].filter(Boolean).join(" + ") || "—"}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </Card>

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
        open={showNew} photoCards={photoCards}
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
