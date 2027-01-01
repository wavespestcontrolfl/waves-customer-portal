// admin-ui-standard: v1
import React, { useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ShieldCheck } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
import { CompactStatSummary, CompactStatDisclosure } from "../../components/admin/CompactStatSummary";
import useCustomerSuggestions from "../../hooks/useCustomerSuggestions";
import { ApplicationFilters, LimitsResult, OtherCustomers, WarningList, applicationDates, exportDates, plainAmount, useSettled } from "./compliance/ComplianceLists";
import {
  ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle,
  Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, Select, TablePagination, Textarea, useConfirmDialog,
  Table, TBody, TD, TH, THead, TR, UiSurface,
} from "../../components/ui";
import KeptRoom from "../../components/KeptRoom";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { getAdminAuthToken, getAdminUser } from "../../lib/adminAuth";
import { etDateString } from "../../lib/timezone";
import CredentialsPage from "./CredentialsPage";
import FieldAiScoreboardTab from "../../components/admin/FieldAiScoreboardTab";
import ActionSlider from "../../components/admin/ActionSlider";
import { API, ErrorState, StatusBadge, downloadFile, fmtDay, headers, plainWords, useFetch, useKeptFetch, useRecordSender } from "./compliance/complianceShared";
import SoloClearanceTab from "./compliance/SoloClearanceTab";
import { CertificateList, CertificatesDialog, CourseHoursDialog } from "./compliance/CertificateRecords";
import { requestReason } from "../../lib/requestReason";

const APPLICATION_PAGE_SIZE = 25;
const titleCaseCounty = (value) => String(value || "").split("_").filter(Boolean)
  .map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

// What needs attention, above the application records it is counted from.
function licenseState({ licensedTechs, expiringLicenses }) {
  if (!licensedTechs) return { sub: "None on file", alert: true };
  return expiringLicenses > 0 ? { sub: `${expiringLicenses} expiring soon`, tone: "warn" } : { sub: "All current" };
}

function DashboardTab({ token }) {
  const { data, known, error, reload } = useKeptFetch(`${API}/dashboard`, token);
  const { data: nitrogenData, known: nitrogenKnown, error: nitrogenError, reload: reloadNitrogen } = useKeptFetch(`${API}/nitrogen-status`, token);
  if (error) return <ErrorState onRetry={reload} className="min-h-20">Couldn't load totals and warnings: {error}</ErrorState>;
  if (!data) return <KeptRoom id="compliance|totals" waiting><ActionFeedback className="min-h-20">Loading totals and warnings…</ActionFeedback></KeptRoom>;
  const blackoutActive = nitrogenKnown && nitrogenData?.activeBlackoutCount > 0;
  // A failed or pending read is unknown, and so is a last copy: never "no blackout".
  const nitrogenTitle = nitrogenError ? "Nitrogen blackout status unknown"
    : !nitrogenKnown ? "Checking nitrogen blackout…"
      : blackoutActive ? "Nitrogen blackout active" : "No active nitrogen blackout";
  return <KeptRoom id="compliance|totals" waiting={false}><HoldUntilFresh held={!known}><div className="space-y-5">
    <div>
      <CompactStatSummary columns={2} items={[
        { label: "Warnings", value: data.warningCount, tone: data.warningCount > 0 ? "warn" : "neutral" },
        { label: "Licensed techs", value: data.licensedTechs, ...licenseState(data) },
      ]} />
      <CompactStatDisclosure label="Application totals" columns={3} items={[
        { label: "YTD applications", value: data.ytdApplications },
        { label: "Unique products", value: data.uniqueProducts },
        { label: "Restricted use apps", value: data.restrictedUseApps },
      ]} />
    </div>
    <WarningList warnings={data.warnings} />
    <Card className={blackoutActive ? "border-alert-fg" : undefined}>
      <CardHeader><CardTitle className={blackoutActive ? "text-alert-fg" : undefined}>
        {nitrogenTitle}
      </CardTitle></CardHeader>
      <CardBody className="space-y-1 text-ui-body text-ink-secondary">
        {nitrogenError && <ErrorState onRetry={reloadNitrogen}>Couldn't load nitrogen status: {nitrogenError}</ErrorState>}
        {nitrogenData?.blackoutPeriods?.map((blackout, index) => <div key={index} className="u-nums">
          {titleCaseCounty(blackout.jurisdiction)}: {fmtDay(blackout.start)} to {fmtDay(blackout.end)}
        </div>)}
      </CardBody>
    </Card>
  </div></HoldUntilFresh></KeptRoom>;
}

function ApplicationRows({ token, qs, page, onPage }) {
  const { data, known, error, reload } = useKeptFetch(`${API}/applications?${qs}`, token);
  return <KeptRoom id="compliance|applications" waiting={!data}>{error ? <ErrorState onRetry={reload}>Couldn't load applications: {error}</ErrorState> : !data ? <PhoneListLoading>Loading applications…</PhoneListLoading> : <HoldUntilFresh noted held={!known}><div className="space-y-4">
    <Card><CardBody className="p-0"><Table layout="records">
      <THead><TR>{["Date", "Product", "Active ingredient", "EPA Reg #", "Rate", "Customer", "Tech", "Method"].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
      <TBody>
        {data?.applications?.map((application) => <TR key={application.id}>
          <TD data-label="Date" className="whitespace-nowrap u-nums">{fmtDay(application.applicationDate)}</TD>
          <TD data-label="Product" className="font-medium text-zinc-900">{application.productName}</TD>
          <TD data-label="Active ingredient" className="text-ink-secondary">{application.activeIngredient || "—"}</TD>
          <TD data-label="EPA Reg #" className="text-ink-secondary u-nums">{application.epaRegNumber || "—"}</TD>
          <TD data-label="Rate" className="u-nums">{application.applicationRate ? plainAmount(application.applicationRate, application.rateUnit) : "—"}</TD>
          <TD data-label="Customer">{application.customerName || "—"}</TD><TD data-label="Tech">{application.techName || "—"}</TD>
          <TD data-label="Method" className="text-ink-secondary">{plainWords(application.applicationMethod) || "—"}</TD>
        </TR>)}
        {!data?.applications?.length && <TR><TD colSpan={8} className="py-8 text-center text-ink-secondary">No applications found</TD></TR>}
      </TBody>
    </Table></CardBody></Card>
    <TablePagination label="Applications" itemLabel="applications" page={page + 1} pageSize={APPLICATION_PAGE_SIZE}
      total={data?.total || 0} totalPages={Math.ceil((data?.total || 0) / APPLICATION_PAGE_SIZE)}
      onPageChange={(next) => onPage(next - 1)} />
  </div></HoldUntilFresh>}</KeptRoom>;
}

function ApplicationLogTab({ token }) {
  const [filters, setFilters] = useState({ range: "all", startDate: "", endDate: "", productName: "", page: 0 });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const exportInFlight = useRef(false);
  // One set of dates for the list and the export, so the file holds what the list shows.
  const dates = applicationDates(filters);
  const productName = useSettled(filters.productName);
  const qs = new URLSearchParams({
    ...(dates.startDate && { startDate: dates.startDate }),
    ...(dates.endDate && { endDate: dates.endDate }),
    ...(productName && { productName }),
    limit: String(APPLICATION_PAGE_SIZE), offset: String(filters.page * APPLICATION_PAGE_SIZE),
  }).toString();
  const exportCSV = async () => {
    if (exportInFlight.current) return;
    exportInFlight.current = true;
    setExporting(true);
    setExportError("");
    try {
      const { fileName, ...range } = exportDates(dates);
      const params = new URLSearchParams(range).toString();
      await downloadFile(`${API}/report/export?${params}`, token, fileName, "Export failed");
    } catch (requestError) {
      setExportError(requestError.message || "Export failed. Please try again.");
    } finally {
      exportInFlight.current = false;
      setExporting(false);
    }
  };
  return <div className="space-y-4">
    <Card><CardBody className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 max-md:w-full md:flex-1">
        <ApplicationFilters filters={filters} onChange={(patch) => setFilters((current) => ({ ...current, ...patch, page: 0 }))} />
      </div>
      <Button onClick={exportCSV} loading={exporting} className="w-full md:w-auto">Export for DACS</Button>
    </CardBody></Card>
    {exportError && <ActionFeedback error>{exportError}</ActionFeedback>}
    <ApplicationRows token={token} qs={qs} page={filters.page} onPage={(page) => setFilters((current) => ({ ...current, page }))} />
  </div>;
}

// A last copy says nothing about today's blackout.
function BlackoutBadge({ known, active }) {
  if (!known) return <Badge>Checking</Badge>;
  return <Badge tone={active ? "alert" : "neutral"}>{active ? "Active" : "Clear"}</Badge>;
}

function ProductLimitsTab({ token }) {
  const [customerId, setCustomerId] = useState("");
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [lookupError, setLookupError] = useState(null);
  const [search, setSearch] = useState("");
  // Only the latest check may land: an older, slower lookup must not
  // show another customer's limits as current.
  const lookupSeq = useRef(0);
  const { data: nitrogenData, known: nitrogenKnown, error: nitrogenError, reload: reloadNitrogen } = useKeptFetch(`${API}/nitrogen-status`, token);
  // label: how a failure names the customer.
  const lookup = async (id, label) => {
    const seq = ++lookupSeq.current;
    setCustomerId(id);
    setLoading(true);
    setResult(null);
    setLookupError(null);
    try {
      const response = await fetch(`${API}/product-limits?customer_id=${encodeURIComponent(id)}`, {
        headers: headers(token),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(requestReason(body.error, response.status));
      if (seq === lookupSeq.current) setResult(body);
    } catch (requestError) {
      console.error(requestError);
      if (seq === lookupSeq.current) setLookupError({ text: `Couldn't check limits for ${label}: ${requestError.message || "request failed"}`, retry: () => lookup(id, label) });
    }
    if (seq === lookupSeq.current) setLoading(false);
  };
  // The result shows under the search box, so a tap far down a list brings it into view
  // (on a wide screen below the page header, which stays pinned over the top of the list).
  const topRef = useRef(null);
  const check = (id, name) => {
    lookup(id, name);
    topRef.current?.scrollIntoView?.({ block: "start" });
  };
  // One box searches both lists: the lawn customers below (open lawn visits only) and every other customer.
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const allLawn = nitrogenData?.customers || [];
  const lawnCustomers = allLawn.filter((customer) => words.every((word) => `${customer.customerName} ${customer.city}`.toLowerCase().includes(word)));
  const { results, failed, paging } = useCustomerSuggestions(search);
  const others = results.filter((customer) => !allLawn.some((listed) => String(listed.customerId) === String(customer.id)));
  return <div className="space-y-6 md:scroll-mt-36" ref={topRef}>
    <SearchInput aria-label="Search customers" value={search} onChange={(event) => setSearch(event.target.value)} />
    {loading && <ActionFeedback>Checking…</ActionFeedback>}
    {lookupError && <ErrorState onRetry={lookupError.retry}>{lookupError.text}</ErrorState>}
    {result?.limits && <LimitsResult result={result} />}
    <OtherCustomers customers={others} failed={failed} paging={paging} onPick={check} />
    <Card>
      <CardHeader><CardTitle>Lawn customers</CardTitle></CardHeader>
      <CardBody className={lawnCustomers.length ? "p-0" : undefined}>
        {nitrogenError ? <ErrorState onRetry={reloadNitrogen}>Couldn't load nitrogen status: {nitrogenError}</ErrorState>
          : !nitrogenData ? <ActionFeedback>Loading lawn customers…</ActionFeedback>
            : lawnCustomers.length ? <HoldUntilFresh held={!nitrogenKnown}><Table layout="records">
          <THead><TR>{["Customer", "City", "Rules", "Lawn type", "Nitrogen applications this year", "Blackout"].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
          <TBody>{lawnCustomers.map((customer) => <TR key={customer.customerId}>
            <TD><button type="button" onClick={() => check(customer.customerId, customer.customerName)} aria-label={`Check limits for ${customer.customerName}`}
              aria-current={customer.customerId === customerId ? "true" : undefined}
              className="u-focus-ring min-h-11 text-left font-medium text-[color:var(--waves-ocean)] underline underline-offset-2">{customer.customerName}</button></TD>
            <TD data-label="City" className="text-ink-secondary">{customer.city}</TD>
            <TD data-label="Rules" className="text-ink-secondary">{(customer.jurisdictions || []).map(titleCaseCounty).join(", ") || "—"}</TD>
            <TD data-label="Lawn type" className="text-ink-secondary">{customer.lawnType}</TD>
            <TD data-label="Nitrogen applications this year" nums>{customer.nitrogenAppsYTD}</TD>
            <TD data-label="Blackout"><BlackoutBadge known={nitrogenKnown} active={customer.blackoutActive} /></TD>
          </TR>)}</TBody>
        </Table></HoldUntilFresh> : <p className="text-ui-body text-ink-secondary">{allLawn.length ? "No lawn customers match the search" : "No lawn customers found"}</p>}
      </CardBody>
    </Card>
  </div>;
}

// ID card and training. The server sends these blocks only for a technician with a hire date; without them the Licenses tab
// shows no training facts. F.S. 482.091 and rule 5E-14.1421.
const TRAINING_CATEGORIES = ["GHP", "L&O", "Termite/WDO", "Fumigation"];
const emptyTrainingDay = () => ({ training_date: etDateString(), hours: "8", category: "GHP", topics: "", trainer_name: "", materials: "" });
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function TrainingFacts({ technician }) {
  const { idCard, training, classroom, renewalTraining } = technician;
  const line = "flex flex-wrap items-center gap-x-2 gap-y-1";
  return <div className="space-y-1.5 text-ui-body">
    <div className={line}><span className="font-medium text-zinc-900">ID card</span>
      <span className="u-nums text-ink-secondary">{idCard.appliedOn ? `applied ${fmtDay(idCard.appliedOn)}` : `apply by ${fmtDay(idCard.applicationDueOn)}`}{idCard.issuedOn ? `, issued ${fmtDay(idCard.issuedOn)}` : ""}</span>
      {idCard.status && <StatusBadge status={idCard.status} />}</div>
    <div className={line}><span className="font-medium text-zinc-900">Training</span>
      <span className="u-nums text-ink-secondary">{training.days} {training.days === 1 ? "day" : "days"}, {training.hours} h</span>
      <Badge tone={training.fiveDaysDone ? "neutral" : "warn"}>{training.fiveDaysDone ? "5-day check met" : "5-day check open"}</Badge></div>
    <div className={line}><span className="font-medium text-zinc-900">Classroom</span>
      <span className="u-nums text-ink-secondary">{classroom.status === "exempt" ? "certified operator" : classroom.doneOn ? `done ${fmtDay(classroom.doneOn)}` : classroom.dueOn ? `due ${fmtDay(classroom.dueOn)}` : "starts when the card is issued"}</span>
      {classroom.status && <StatusBadge status={classroom.status} />}</div>
    {renewalTraining.dueBy && <div className={line}><span className="font-medium text-zinc-900">Renewal training</span>
      <span className="u-nums text-ink-secondary">{renewalTraining.status === "exempt" ? "certified operator" : `by ${fmtDay(renewalTraining.dueBy)}`}</span>
      {renewalTraining.status && <StatusBadge status={renewalTraining.status} />}</div>}
  </div>;
}

function TrainingLogDialog({ token, technician, onClose }) {
  const url = `${API}/licenses/${technician.id}/training-days`;
  const { data, loading, error, reload } = useFetch(url, token);
  const [form, setForm] = useState(emptyTrainingDay);
  const [editing, setEditing] = useState(null);
  const dateRef = useRef(null);
  const { send, saving, saveError, close } = useRecordSender(token, reload, onClose);
  const set = (field) => (event) => setForm((current) => ({ ...current, [field]: event.target.value }));
  const startEdit = (day) => {
    setEditing(day.id);
    setForm({ training_date: day.trainingDate, hours: String(day.hours), category: day.category, topics: day.topics, trainer_name: day.trainerName, materials: day.materials || "" });
    // The form sits under the list, so a long list would leave it off the screen.
    dateRef.current?.focus();
    dateRef.current?.form?.scrollIntoView?.({ block: "start" });
  };
  const stopEdit = () => { setEditing(null); setForm(emptyTrainingDay()); };
  const saveDay = async (event) => {
    event.preventDefault();
    const body = JSON.stringify({ ...form, hours: Number(form.hours), materials: form.materials || null });
    const saved = await (editing ? send(`${url}/${editing}`, { method: "PUT", body }, "Couldn't save the day") : send(url, { method: "POST", body }, "Couldn't add the day"));
    if (!saved) return;
    setEditing(null);
    setForm((current) => ({ ...emptyTrainingDay(), category: current.category, trainer_name: current.trainer_name }));
  };
  const removeDay = (day) => send(`${url}/${day.id}`, { method: "DELETE" }, "Couldn't remove the day");
  const summary = data?.summary;
  return <Dialog open onClose={close} size="lg">
    <DialogHeader onClose={close} closeDisabled={saving}><DialogTitle>Training log</DialogTitle></DialogHeader>
    <DialogBody className="space-y-4">
      <p className="text-ui-body font-medium text-zinc-900">{technician.name}</p>
      {error ? <ErrorState onRetry={reload}>Couldn't load the training log: {error}</ErrorState>
        : loading || !data ? <ActionFeedback>Loading…</ActionFeedback>
          : <>
            <p className="text-ui-body text-ink-secondary">{summary.days} {summary.days === 1 ? "day" : "days"}, {summary.hours} of 40 hours. {summary.fiveDaysDone ? "5 days in one category are logged." : "5 days in one category are not logged yet."}</p>
            {data.days.length > 0 && <Table layout="records">
              <THead><TR>{["Date", "Hours", "Category", "Topics", "Trainer", ""].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
              <TBody>{data.days.map((day) => <TR key={day.id}>
                <TD className="u-nums">{fmtDay(day.trainingDate)}</TD>
                <TD data-label="Hours" nums>{day.hours}</TD>
                <TD data-label="Category">{day.category}</TD>
                <TD data-label="Topics" className="text-ink-secondary">{day.topics}{day.materials ? ` (materials: ${day.materials})` : ""}</TD>
                <TD data-label="Trainer" className="text-ink-secondary">{day.trainerName}</TD>
                <TD className="whitespace-nowrap text-right"><Button variant="ghost" disabled={saving} onClick={() => startEdit(day)}>Edit</Button><RemoveDayButton day={day} disabled={saving || Boolean(editing)} onRemove={removeDay} /></TD>
              </TR>)}</TBody>
            </Table>}
          </>}
      <form onSubmit={saveDay} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Date" required><Input ref={dateRef} type="date" value={form.training_date} onChange={set("training_date")} required /></Field>
          <Field label="Hours" required><Input type="number" step="0.25" min="0.25" max="16" value={form.hours} onChange={set("hours")} required /></Field>
          <Field label="Category" required><Select value={form.category} onChange={set("category")}>{TRAINING_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}</Select></Field>
        </div>
        <Field label="Topics covered" required><Textarea rows={2} value={form.topics} onChange={set("topics")} required /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Trainer (certified operator)" required><Input value={form.trainer_name} onChange={set("trainer_name")} required /></Field>
          <Field label="Materials used"><Input value={form.materials} onChange={set("materials")} /></Field>
        </div>
        {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
        <div className="flex gap-2">
          <Button type="submit" loading={saving}>{editing ? "Save" : "Add day"}</Button>
          {editing && <Button variant="ghost" disabled={saving} onClick={stopEdit}>Cancel</Button>}
        </div>
      </form>
    </DialogBody>
  </Dialog>;
}

// A logged day is part of the 40-hour record the rule requires: removing one asks first.
function RemoveDayButton({ day, disabled, onRemove }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const remove = async () => {
    const question = `Remove the ${day.category} training day of ${fmtDay(day.trainingDate)} (${day.hours} hours)?`;
    if (await confirm(question, { title: "Remove training day", confirmLabel: "Remove day" })) onRemove(day);
  };
  return <><Button variant="ghost" disabled={disabled} onClick={remove}>Remove</Button>{confirmDialog}</>;
}

// The 40-hour record as a printable page (rule 5E-14.1421: keep it 2 years). The note is typed here and is not saved.
function recordHtml(record, note) {
  const rows = record.days.map((day) => `<tr><td>${escapeHtml(fmtDay(day.trainingDate))}</td><td>${escapeHtml(day.hours)}</td><td>${escapeHtml(day.category)}</td><td>${escapeHtml(day.topics)}</td><td>${escapeHtml(day.trainerName)}</td><td>${escapeHtml(day.materials || "")}</td></tr>`).join("");
  const signatures = record.signatures.map((block) => `<h2>${escapeHtml(block.role)}</h2>${block.lines.map((label) => `<p class="sig">${escapeHtml(label)}: ______________________________</p>`).join("")}`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(record.heading)}</title><style>
body{font:14px/1.45 system-ui,sans-serif;color:#111;margin:32px}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}p{margin:4px 0}
table{border-collapse:collapse;width:100%;margin-top:12px}th,td{border:1px solid #888;padding:6px 8px;text-align:left;vertical-align:top}.sig{margin:14px 0}
</style></head><body><h1>${escapeHtml(record.heading)}</h1><p>${escapeHtml(record.authority)}. ${escapeHtml(record.retention)}</p>
<p>Employee: <strong>${escapeHtml(record.technician.name)}</strong>${record.technician.hireDate ? `, hired ${escapeHtml(fmtDay(record.technician.hireDate))}` : ""}</p>
<table><thead><tr><th>Date</th><th>Hours</th><th>Category</th><th>Topics covered</th><th>Trainer</th><th>Materials</th></tr></thead><tbody>${rows}</tbody></table>
<p><strong>Total: ${escapeHtml(record.totals.days)} days, ${escapeHtml(record.totals.hours)} hours.</strong></p>
${note ? `<h2>Course syllabus and notes</h2><p>${escapeHtml(note).replace(/\n/g, "<br>")}</p>` : ""}${signatures}</body></html>`;
}

function TrainingRecordDialog({ token, technician, onClose }) {
  const { data, loading, error, reload } = useFetch(`${API}/licenses/${technician.id}/training-record`, token);
  const [note, setNote] = useState("");
  const [printError, setPrintError] = useState(null);
  const print = () => {
    const win = window.open("", "_blank");
    // A blocked page used to do nothing at all.
    setPrintError(win ? null : "The print page did not open. Allow pop-ups for this site, or open the portal in a browser, then press Print again.");
    if (!win) return;
    win.document.open();
    win.document.write(recordHtml(data, note));
    win.document.close();
    win.focus();
    win.print();
  };
  return <Dialog open onClose={onClose} size="lg">
    <DialogHeader onClose={onClose}><DialogTitle>Print record</DialogTitle></DialogHeader>
    <DialogBody className="space-y-4">
      {error ? <ErrorState onRetry={reload}>Couldn't load the record: {error}</ErrorState>
        : loading || !data ? <ActionFeedback>Loading…</ActionFeedback>
          : <>
            <div>
              <p className="text-ui-body font-medium text-zinc-900">{data.heading}</p>
              <p className="text-ui-body text-ink-secondary">{data.authority}. {data.retention}</p>
              <p className="text-ui-body text-ink-secondary">{data.technician.name}: {data.totals.days} {data.totals.days === 1 ? "day" : "days"}, {data.totals.hours} of 40 hours.</p>
            </div>
            <Field label="Course syllabus and notes (printed, not saved)" help="Add the written course syllabus here when the daily topics do not cover it."><Textarea rows={3} value={note} onChange={(event) => setNote(event.target.value)} /></Field>
            {printError && <ActionFeedback error>{printError}</ActionFeedback>}
          </>}
    </DialogBody>
    <DialogFooter><Button onClick={print} disabled={!data}>Print</Button></DialogFooter>
  </Dialog>;
}

function PersonFacts({ title, children }) {
  return <section className="min-w-0 space-y-1.5 text-ui-body"><h3 className="m-0 text-ui-body font-medium text-ink-secondary">{title}</h3>{children}</section>;
}

function PersonCard({ token, technician, onEdit, onOpen }) {
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState("");
  const downloadApplication = async () => {
    setApplying(true);
    setApplyError("");
    try {
      await downloadFile(`${API}/licenses/${technician.id}/id-card-application`, token, `FDACS-13606 ${technician.name}.pdf`, "Couldn't fill in the ID card application");
    } catch (error) {
      setApplyError(error.message);
    } finally {
      setApplying(false);
    }
  };
  return <Card><CardBody className="space-y-4">
    <h2 className="m-0 text-16 font-medium text-zinc-900">{technician.name}</h2>
    <div className="grid gap-x-8 gap-y-4 lg:grid-cols-3">
      <PersonFacts title="License">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="u-nums">{technician.license || "No license number"}</span>{technician.license && <StatusBadge status={technician.licenseStatus} />}</div>
        {technician.licenseExpiry && <div className="u-nums text-ink-secondary">expires {fmtDay(technician.licenseExpiry)}</div>}
        {Array.isArray(technician.licenseCategories) && <div className="text-ink-secondary">{technician.licenseCategories.join(", ")}</div>}
      </PersonFacts>
      <PersonFacts title="Certificates"><CertificateList certificates={technician.certificates} /></PersonFacts>
      {technician.idCard && <PersonFacts title="ID card and training"><TrainingFacts technician={technician} /></PersonFacts>}
    </div>
    <ActionSlider label={`Actions for ${technician.name}`} actions={[
      { key: "edit", label: "Edit license", onClick: (event) => onEdit(event, technician) },
      { key: "application", label: "ID application", variant: "row", loading: applying, onClick: downloadApplication },
      { key: "certificates", label: "Certificates", variant: "row", onClick: (event) => onOpen(event, { Dialog: CertificatesDialog, technician }) },
      { key: "courses", label: "Course hours", variant: "row", onClick: (event) => onOpen(event, { Dialog: CourseHoursDialog, technician }) },
      technician.idCard && { key: "log", label: "Training log", variant: "row", onClick: (event) => onOpen(event, { Dialog: TrainingLogDialog, technician }) },
      technician.idCard && { key: "record", label: "Print record", variant: "row", onClick: (event) => onOpen(event, { Dialog: TrainingRecordDialog, technician }) },
    ]} />
    {applyError && <ActionFeedback error>{applyError}</ActionFeedback>}
  </CardBody></Card>;
}

function LicensesTab({ token }) {
  const { data, fresh, error, reload } = useKeptFetch(`${API}/licenses`, token);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [record, setRecord] = useState(null);
  const savingRef = useRef(false);
  const startEdit = (event, technician) => {
    event.currentTarget.focus({ preventScroll: true });
    setEditing(technician.id);
    setSaveError(null);
    setForm({
      fl_applicator_license: technician.license || "", license_expiry: technician.licenseExpiry || "", license_categories: technician.licenseCategories || [],
      ...(technician.idCard ? {
        id_card_applied_on: technician.idCard.appliedOn || "",
        id_card_issued_on: technician.idCard.issuedOn || "",
        classroom_hours_done_on: technician.classroom.doneOn || "",
        renewal_training_done_on: technician.renewalTraining.doneOn || "",
      } : {}),
    });
  };
  const closeEditor = () => {
    if (!savingRef.current) {
      setEditing(null);
      setSaveError(null);
    }
  };
  const save = async (event) => {
    event.preventDefault();
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await fetch(`${API}/licenses/${editing}`, {
      method: "PUT",
      headers: headers(token),
      body: JSON.stringify(form),
    });
      // A refusal carries the server's reason (a date it cannot read, a license number too long): show it, not only the status number.
      if (!response.ok) throw new Error(requestReason((await response.json().catch(() => ({})))?.error, response.status, "PUT"));
      setEditing(null);
      reload();
    } catch (requestError) {
      setSaveError(`Couldn't save the license: ${requestError?.message || "Request failed"}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const openRecord = (event, next) => { event.currentTarget.focus({ preventScroll: true }); setRecord(next); };
  const closeRecord = (changed) => { setRecord(null); if (changed === true) reload(); };
  if (error) return <ErrorState onRetry={reload} className="min-h-20">Couldn't load licenses: {error}</ErrorState>;
  if (!data) return <PhoneListLoading>Loading licenses…</PhoneListLoading>;
  const editingTechnician = data?.technicians?.find((technician) => technician.id === editing);
  const dateField = (label, field) => <Field label={label}><Input type="date" value={form[field] || ""} onChange={(event) => setForm((current) => ({ ...current, [field]: event.target.value }))} /></Field>;
  return <>
    <HoldUntilFresh held={!fresh}><div className="space-y-4">{data?.technicians?.map((technician) => <PersonCard key={technician.id} token={token} technician={technician} onEdit={startEdit} onOpen={openRecord} />)}</div></HoldUntilFresh>
    <Dialog open={editing !== null} onClose={closeEditor}>
      <DialogHeader><DialogTitle>Edit license</DialogTitle></DialogHeader>
      <form onSubmit={save} className="flex min-h-0 flex-col">
        <DialogBody className="space-y-4">
          <p className="text-ui-body font-medium text-zinc-900">{editingTechnician?.name}</p>
          <Field label="License #"><Input value={form.fl_applicator_license || ""} onChange={(event) => setForm((current) => ({ ...current, fl_applicator_license: event.target.value }))} /></Field>
          <Field label="Expiry"><Input type="date" value={form.license_expiry || ""} onChange={(event) => setForm((current) => ({ ...current, license_expiry: event.target.value }))} /></Field>
          {editingTechnician?.idCard && <>
            {dateField("ID card applied", "id_card_applied_on")}
            {dateField("ID card issued (date printed on the card)", "id_card_issued_on")}
            {dateField("4 classroom hours done", "classroom_hours_done_on")}
            {dateField("Renewal training done (2 hours)", "renewal_training_done_on")}
          </>}
          {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
        </DialogBody>
        <DialogFooter><Button variant="ghost" onClick={closeEditor} disabled={saving}>Cancel</Button><Button type="submit" loading={saving}>Save</Button></DialogFooter>
      </form>
    </Dialog>
    {record && <record.Dialog token={token} technician={record.technician} onClose={closeRecord} />}
  </>;
}

const COMPLIANCE_TABS = [
  { key: "log", label: "Applications" },
  { key: "limits", label: "Limits" },
  { key: "licenses", label: "Licenses" },
  { key: "work-alone", label: "Clearance", adminOnly: true },
  { key: "credentials", label: "Credentials", adminOnly: true },
  { key: "field-ai", label: "Scoring", adminOnly: true },
];

export default function CompliancePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const isAdmin = getAdminUser()?.role === "admin";
  const visibleTabs = COMPLIANCE_TABS.filter(({ adminOnly }) => !adminOnly || isAdmin);
  const visibleTabKeys = new Set(visibleTabs.map(({ key }) => key));
  const requestedTab = searchParams.get("tab");
  // Applications opens first, and for links to the old Dashboard tab.
  const tab = visibleTabKeys.has(requestedTab) ? requestedTab : "log";
  const token = getAdminAuthToken();
  useRenderedTabBeacon("/admin/compliance", tab, [searchParams]);
  const selectTab = (nextTab) => {
    if (nextTab === tab) return;
    const nextParams = new URLSearchParams(searchParams);
    if (nextTab === "log") nextParams.delete("tab"); else nextParams.set("tab", nextTab);
    setSearchParams(nextParams);
  };
  return <UiSurface density="comfortable" className="mx-auto max-w-[1300px] text-ui-body text-ink-primary"><MobileActionScope>
    <AdminCommandHeader swipe variant="workspace" title="Compliance" icon={ShieldCheck} sections={visibleTabs}
      activeKey={tab} onSectionChange={selectTab} ariaLabel="Compliance section"
      navGridClassName={isAdmin ? "grid-cols-2 lg:grid-cols-6" : "grid-cols-2 lg:grid-cols-3"} />
    {tab === "log" && <div className="space-y-5"><DashboardTab token={token} /><ApplicationLogTab token={token} /></div>}
    {tab === "limits" && <ProductLimitsTab token={token} />}
    {tab === "licenses" && <LicensesTab token={token} />}
    {tab === "work-alone" && isAdmin && <SoloClearanceTab token={token} />}
    {tab === "credentials" && isAdmin && <CredentialsPage />}
    {tab === "field-ai" && isAdmin && <FieldAiScoreboardTab token={token} />}
    </MobileActionScope></UiSurface>;
}
