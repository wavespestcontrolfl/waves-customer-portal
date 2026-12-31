import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { Button, Field, Input, Textarea, Card, ActionFeedback, cn } from "../../components/ui";
import { Fragment, useState, useEffect, useCallback, useRef } from "react";
import { ChevronRight } from "lucide-react";
import PestBandTests from "./PestBandTests";
import { etDateString, etDatetimeLocalToISO, formatETDate } from "../../lib/timezone";
import { requestReason } from "../../lib/requestReason";
// admin-ui-standard: v1
const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json"
    },
    ...options
  }).then(async r => {
    const body = await r.json().catch(() => ({}));
    // A refused entry names the number that is wrong in `details`: show it.
    const details = Array.isArray(body.details) ? body.details.join("; ") : "";
    if (!r.ok) throw new Error([requestReason(body.error, r.status, options.method), details].filter(Boolean).join(": "));
    return body;
  });
}
// Pure: gal/1,000 sqft = captured_gallons / (test_area_sqft / 1000).
// Returns null when inputs aren't both finite + positive.
export function computeCarrierRate(testAreaSqft, capturedGallons) {
  const a = Number(testAreaSqft);
  const g = Number(capturedGallons);
  if (!Number.isFinite(a) || !Number.isFinite(g) || a <= 0 || g <= 0) return null;
  // Round to 3 decimals so display doesn't suggest false precision.
  return Math.round(g / (a / 1000) * 1000) / 1000;
}
function calibrationStatusLabel(status) {
  if (status === "field_verified") return "Field verified";
  // The owner's standing number (owner 2026-11-27, "we will use the best guess"): not a sprayer test.
  if (status === "owner_estimate") return "Owner estimate";
  if (status === "estimated_not_field_verified") return "Estimate, not field verified";
  return status ? status.replace(/_/g, " ").replace(/^./, c => c.toUpperCase()) : "";
}
// A row with no expiry shows no expiry line. An owner estimate with no expiry (owner 2026-11-27) is never prompted for a field test;
// any other row that is not field verified is (an estimate with no expiry still is: the tank sheet asks for its test).
const standingEstimate = (calibration) => calibration.calibration_status === "owner_estimate" && !calibration.expires_at;
const promptsVerify = (calibration) => calibration.calibration_status !== "field_verified" && !standingEstimate(calibration);
const expired = (calibration) => Boolean(calibration?.expires_at) && Date.parse(calibration.expires_at) < Date.now();
const rateText = (rate) => `${Number(rate)} gal per 1,000 sq ft`;
const loaded = { value: null, error: "", pending: true };

// One save at a time. `run(work)` answers whether it went through; a refusal is kept in `error`.
function useSaving(onBusy) {
  const working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mark = (value) => {
    working.current = value;
    setBusy(value);
    onBusy(value);
  };
  const run = async (failed, work) => {
    if (working.current) return false;
    mark(true);
    setError("");
    try {
      await work();
      return true;
    } catch (e) {
      setError(`${failed}: ${e.message}`);
      return false;
    } finally {
      mark(false);
    }
  };
  return { busy, error, run };
}

function useForm(empty) {
  const [form, setForm] = useState(empty);
  const field = (key) => ({ value: form[key], onChange: (event) => setForm({ ...form, [key]: event.target.value }) });
  return { form, field, clear: () => setForm(empty) };
}

function VerifyForm({ calibration, onSaved, onCancel, onBusy }) {
  const { form, field } = useForm(() => ({ area: "", gallons: "", date: etDateString(), notes: "" }));
  const { busy, error, run } = useSaving(onBusy);
  const rate = computeCarrierRate(form.area, form.gallons);
  const save = () => run("Verification failed", async () => {
    const d = await adminFetch(`/admin/equipment-systems/calibrations/${calibration.id}/verify`, {
      method: "POST",
      body: JSON.stringify({
        verified_test_area_sqft: Number(form.area),
        verified_captured_gallons: Number(form.gallons),
        verified_at: etDatetimeLocalToISO(`${form.date}T12:00`),
        verification_notes: form.notes || null
      })
    });
    onSaved(d.calibration);
  });
  return <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
      <Field label="Square feet sprayed"><Input type="number" inputMode="numeric" step="1" disabled={busy} {...field("area")} /></Field>
      <Field label="Gallons used"><Input type="number" inputMode="decimal" step="0.01" disabled={busy} {...field("gallons")} /></Field>
      <Field label="Date tested"><Input type="date" disabled={busy} {...field("date")} /></Field>
      <Field label="Notes" className="md:col-span-2"><Textarea rows={2} disabled={busy} {...field("notes")} /></Field>
      {rate != null && <div role="status" className="text-14 font-medium md:col-span-2">{rateText(rate)}</div>}
      {error && <ActionFeedback error className="md:col-span-2">{error}</ActionFeedback>}
      <div className="flex gap-2 md:col-span-2 [&>*]:flex-1 md:[&>*]:flex-none">
        <Button type="button" variant="primary" disabled={rate == null || !form.date || busy} loading={busy} onClick={save}>Save</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>;
}

const NEW_TEST = { area: "", gallons: "", pressure: "", rpm: "", notes: "" };
function NewTestForm({ systemId, onSaved, onBusy }) {
  const { form, field, clear } = useForm(NEW_TEST);
  const { busy, error, run } = useSaving(onBusy);
  const [saved, setSaved] = useState(false);
  const rate = computeCarrierRate(form.area, form.gallons);
  const save = async () => {
    setSaved(false);
    const done = await run("Save failed", async () => {
      const payload = { carrier_gal_per_1000: rate, test_area_sqft: Number(form.area), captured_gallons: Number(form.gallons) };
      if (form.pressure !== "") payload.pressure_psi = Number(form.pressure);
      if (form.rpm !== "") payload.engine_rpm_setting = String(form.rpm);
      if (form.notes !== "") payload.notes = form.notes;
      const d = await adminFetch(`/admin/equipment-systems/${systemId}/calibrations`, { method: "POST", body: JSON.stringify(payload) });
      onSaved(d.calibration);
    });
    if (!done) return;
    clear();
    setSaved(true);
  };
  return <div className="mt-4">
      <h3 className="mb-3 text-14 font-medium text-ink-primary">New calibration test</h3>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Square feet sprayed"><Input type="number" inputMode="decimal" step="1" disabled={busy} {...field("area")} /></Field>
        <Field label="Gallons used"><Input type="number" inputMode="decimal" step="0.01" disabled={busy} {...field("gallons")} /></Field>
        <Field label="Pressure (PSI)"><Input type="number" inputMode="decimal" step="1" disabled={busy} {...field("pressure")} /></Field>
        <Field label="Engine RPM"><Input type="text" disabled={busy} {...field("rpm")} /></Field>
        <Field label="Notes" className="col-span-2"><Textarea rows={2} disabled={busy} {...field("notes")} /></Field>
      </div>
      {rate != null && <div role="status" className="mt-3 text-14 font-medium">{rateText(rate)}</div>}
      {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
      <Button type="button" variant="primary" className="mt-3 w-full md:w-auto" disabled={rate == null || busy} loading={busy} onClick={save}>Save calibration</Button>
      {saved && <div role="status" className="mt-2 text-14">Saved</div>}
    </div>;
}

const assetName = (asset) => asset && [asset.asset_tag, asset.name].filter(Boolean).join(" ");
const names = (assets) => (assets || []).map(assetName).join(", ");
// What the sprayer is made of, from the office's report. A technician gets no report, so no links.
function linkFacts(link) {
  if (!link) return [];
  const parts = Object.entries(link.component_assets || {}).filter(([, asset]) => asset);
  return [
    ["Asset", assetName(link.primary_equipment)],
    ...parts.map(([role, asset]) => [role.replace(/_/g, " ").replace(/^./, c => c.toUpperCase()), assetName(asset)]),
  ];
}
function verifiedText({ verified_at: at, verified_test_area_sqft: area, verified_captured_gallons: gallons }) {
  if (!at) return "";
  return [formatETDate(at), area && `${Number(area)} sq ft`, gallons && `${Number(gallons)} gal`].filter(Boolean).join(", ");
}

function SystemFacts({ system, calibration, link }) {
  const facts = [
    ["Expires", calibration?.expires_at && formatETDate(calibration.expires_at)],
    ["Verified", calibration && verifiedText(calibration)],
    ["Tank", system.tank_capacity_gal && `${Number(system.tank_capacity_gal)} gal`],
    ...linkFacts(link),
    ["Notes", system.notes],
  ].filter(([, value]) => value);
  return <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-14">
      {facts.map(([label, value]) => <Fragment key={label}><dt className="text-ink-secondary">{label}</dt><dd className="m-0 min-w-0 text-ink-primary [overflow-wrap:anywhere]">{value}</dd></Fragment>)}
    </dl>;
}

// The opened sprayer. It is read again on opening, so what a save replaces is what the server holds now.
function SystemDetail({ system, link, readOnly, busy, onCalibration, onBusy }) {
  const [detail, setDetail] = useState(loaded);
  const [attempt, setAttempt] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const announce = useRef(onCalibration);
  announce.current = onCalibration;
  useEffect(() => {
    let stale = false;
    setDetail(loaded);
    adminFetch(`/admin/equipment-systems/${system.id}`).then(value => {
      if (stale) return;
      setDetail({ value, error: "", pending: false });
      announce.current(value.calibration || null, false);
    }).catch(error => {
      if (!stale) setDetail({ value: null, error: error.message, pending: false });
    });
    return () => {
      stale = true;
    };
  }, [system.id, attempt]);
  if (detail.error) return <ActionFeedback error onRetry={() => setAttempt(n => n + 1)}>Could not load current calibration: {detail.error}</ActionFeedback>;
  if (detail.pending) return <div className="text-14 text-ink-secondary">Loading current calibration…</div>;
  const calibration = detail.value.calibration || null;
  const onSaved = (next) => {
    setVerifying(false);
    setDetail(current => ({ ...current, value: { ...current.value, calibration: next } }));
    onCalibration(next, true);
  };
  return <>
      {!calibration && <div className="mb-2 text-14 text-alert-fg">Treatment plans cannot use it until it is calibrated.</div>}
      <SystemFacts system={system} calibration={calibration} link={link} />
      {!readOnly && calibration && promptsVerify(calibration) && !verifying && <Button type="button" variant="primary" className="mt-4 w-full md:w-auto" disabled={busy} onClick={() => setVerifying(true)}>Verify</Button>}
      {verifying && <VerifyForm calibration={calibration} onSaved={onSaved} onCancel={() => setVerifying(false)} onBusy={onBusy} />}
      <PestBandTests detail={detail.value} readOnly={readOnly} request={adminFetch} />
      {!readOnly && !verifying && <NewTestForm systemId={system.id} onSaved={onSaved} onBusy={onBusy} />}
    </>;
}

// `calibration`: undefined while the numbers are not known, null when the sprayer has none.
function CalibrationText({ calibration }) {
  if (calibration === undefined) return null;
  if (calibration === null) return <span className="font-semibold text-alert-fg">Not calibrated</span>;
  return <>
      <span className="font-medium u-nums">{rateText(calibration.carrier_gal_per_1000)}</span>
      {expired(calibration)
        ? <span className="font-semibold text-alert-fg">Expired</span>
        : <span>{calibrationStatusLabel(calibration.calibration_status)}</span>}
    </>;
}

function SystemRow({ system, calibration, open, locked, onToggle, children }) {
  return <li className="border-t border-zinc-200 first:border-t-0">
      <button type="button" aria-expanded={open} disabled={locked} onClick={onToggle} className="u-focus-ring flex min-h-[64px] w-full items-center gap-3 border-0 bg-transparent px-3 py-3 text-left">
        <span className="min-w-0 flex-1">
          <span className="block text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{system.name}</span>
          <span className="mt-1 flex flex-wrap gap-x-3 text-14 text-ink-secondary"><CalibrationText calibration={calibration} /></span>
        </span>
        <ChevronRight size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", open && "rotate-90")} />
      </button>
      {open && <div className="px-3 pb-4">{children}</div>}
    </li>;
}

// The sprayers and the active number of each. The numbers are a read of their own: if it fails the list still opens.
function useSystems() {
  const [systems, setSystems] = useState(loaded);
  const [numbers, setNumbers] = useState(loaded);
  const load = useCallback(() => {
    const read = async (path, key, set) => {
      set(loaded);
      try {
        const d = await adminFetch(path);
        set({ value: d[key] || [], error: "", pending: false });
      } catch (error) {
        set({ value: null, error: error.message, pending: false });
      }
    };
    read("/admin/equipment-systems", "systems", setSystems);
    read("/admin/equipment-systems/calibrations", "calibrations", setNumbers);
  }, []);
  useEffect(() => { load(); }, [load]);
  // What one sprayer's own read or save answered counts over the list, and stands when the list could not be read.
  const [own, setOwn] = useState({});
  const replace = (systemId, calibration) => setOwn(current => ({ ...current, [systemId]: calibration }));
  const numberOf = (systemId) => {
    if (systemId in own) return own[systemId];
    return numbers.value ? numbers.value.find(row => row.equipment_system_id === systemId) || null : undefined;
  };
  return { systems, numbersError: numbers.error, load, replace, numberOf };
}

// The reconciliation report names the tax register's purchase cost and book value, so the server answers the office only:
// a technician never asks (owner 2026-11-04).
function useReport(readOnly, busy) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const load = useCallback(async () => {
    if (readOnly) return;
    const seq = ++sequence.current;
    setError("");
    try {
      const d = await adminFetch("/admin/equipment-systems/reconciliation");
      if (seq === sequence.current) setReport(d);
    } catch (e) {
      if (seq === sequence.current) setError(e.message);
    }
  }, [readOnly]);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 0, enabled: !readOnly && !busy });
  return { report, error, load };
}

// readOnly: technicians see calibrations but cannot record or verify them
// (owner 2026-10-03: calibration is not set up yet; skipped for now).
export default function EquipmentCalibrationPanel({ readOnly = false } = {}) {
  const [openId, setOpenId] = useState(null);
  const [busy, setBusy] = useState(false);
  const { systems, numbersError, load, replace, numberOf } = useSystems();
  const report = useReport(readOnly, busy);
  const onCalibration = (systemId) => (calibration, saved) => {
    replace(systemId, calibration);
    if (saved) report.load();
  };
  return <div>
      {(systems.error || numbersError) && <ActionFeedback error onRetry={load} className="mb-4">Could not load calibrations: {systems.error || numbersError}</ActionFeedback>}
      {systems.pending && <div className="min-h-24 text-ink-secondary">Loading calibrations…</div>}
      {systems.value?.length === 0 && <Card className="p-6 text-ink-secondary">No sprayers</Card>}
      {systems.value?.length > 0 && <Card className="overflow-hidden">
          <ul className="m-0 list-none p-0">
            {systems.value.map(system => <SystemRow key={system.id} system={system} calibration={numberOf(system.id)} open={openId === system.id} locked={busy} onToggle={() => setOpenId(openId === system.id ? null : system.id)}>
                <SystemDetail system={system} link={report.report?.systems?.find(s => s.id === system.id)} readOnly={readOnly} busy={busy} onCalibration={onCalibration(system.id)} onBusy={setBusy} />
              </SystemRow>)}
          </ul>
        </Card>}
      {report.error && <ActionFeedback error onRetry={report.load} className="mt-4">Could not load missing links: {report.error}</ActionFeedback>}
      {report.report && <MissingLinks report={report.report} />}
    </div>;
}

// What the server's report says is not linked, by its own rules (a retired item, or one too cheap for the tax register, is no gap).
const LINK_GAPS = [
  { title: "Sprayers with no asset", types: ["system_unlinked", "system_inactive_equipment_link"], from: "systems", match: "suggested_equipment_matches" },
  { title: "Equipment not in the tax register", types: ["equipment_missing_tax_link", "equipment_stale_tax_link"], from: "equipment", match: "suggested_tax_matches" },
  { title: "Tax register items with no equipment", types: ["tax_asset_unlinked"], from: "tax_register", match: "suggested_equipment_matches" },
];
function MissingLinks({ report }) {
  return LINK_GAPS.map(({ title, types, from, match }) => {
    const ids = new Set((report.issues || []).filter(issue => types.includes(issue.type)).map(issue => issue.id));
    const rows = (report[from] || []).filter(row => ids.has(row.id));
    return rows.length > 0 && <GapList key={title} title={title} rows={rows} match={match} />;
  });
}
function GapList({ title, rows, match }) {
  const [all, setAll] = useState(false);
  return <Card className="mt-4 p-4">
      <h3 className="m-0 text-14 font-medium text-ink-primary">{title} <span className="text-ink-secondary u-nums">{rows.length}</span></h3>
      <ul className="m-0 mt-1 list-none p-0">
        {(all ? rows : rows.slice(0, 5)).map(row => <li key={row.id} className="border-t border-zinc-200 py-2 text-14 first:border-t-0 [overflow-wrap:anywhere]">
            {assetName(row)}
            {row[match]?.length > 0 && <span className="block text-ink-secondary">Maybe {names(row[match])}</span>}
          </li>)}
      </ul>
      {rows.length > 5 && !all && <Button type="button" variant="ghost" onClick={() => setAll(true)}>Load</Button>}
    </Card>;
}
