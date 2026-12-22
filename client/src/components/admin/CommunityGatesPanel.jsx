// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCallback, useEffect, useRef, useState } from "react";
import { GoogleMap, Marker, useJsApiLoader } from "@react-google-maps/api";
import { ActionFeedback, Badge, Button, Card, CardBody, Checkbox, Field, Input, SearchInput, Select } from "../ui";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";

const MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || "";
const DEFAULT_CENTER = { lat: 27.4467, lng: -82.4357 };

const ACCESS_OPTIONS = [
  { value: "guardhouse", label: "Guardhouse" },
  { value: "keypad", label: "Keypad" },
  { value: "vendor", label: "Vendor gate" },
  { value: "qr_pass", label: "QR / pass" },
  { value: "open_exit", label: "Open exit" },
  { value: "resident_only", label: "Resident only (do not use)" },
  { value: "unknown", label: "Other / unknown" },
];
const ACCESS_LABELS = Object.fromEntries(ACCESS_OPTIONS.map((o) => [o.value, o.label]));
const EDIT_STATUS_OPTIONS = [
  { value: "verified", label: "Verified (route traffic)" },
  { value: "observed", label: "Needs review" },
  { value: "disputed", label: "Disputed (paused)" },
  { value: "temp_closed", label: "Temp closed (paused)" },
];
const STATUS_FILTERS = [
  { value: "", label: "All statuses" },
  { value: "observed", label: "Needs review" },
  { value: "disputed", label: "Disputed" },
  { value: "verified", label: "Verified" },
  { value: "restricted", label: "Resident only" },
  { value: "temp_closed", label: "Temp closed" },
];
const HOURS_PRESETS = [
  { value: "24_7", label: "24/7 (no hour restriction)", rule: null },
  { value: "wk_7_17", label: "Mon–Fri 7:00 AM – 5:00 PM", rule: { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 } },
  { value: "wk_7_16", label: "Mon–Fri 7:00 AM – 4:00 PM", rule: { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 960 } },
  { value: "ms_7_17", label: "Mon–Sat 7:00 AM – 5:00 PM", rule: { days: [1, 2, 3, 4, 5, 6], openMin: 420, closeMin: 1020 } },
];

async function apiJson(path, options = {}) {
  const res = await rawAdminFetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function fmtWait(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 60) return `${Math.round(n)}s`;
  const m = Math.floor(n / 60); const s = Math.round(n % 60);
  return s ? `${m}m ${s}s` : `${m}m`;
}

function parseCoords(lat, lng) {
  if (String(lat).trim() === "" || String(lng).trim() === "") return null;
  const la = Number(lat); const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  if (Math.round(la * 1e6) === 0 && Math.round(ln * 1e6) === 0) return null;
  return { lat: la, lng: ln };
}

function presetKeyForRule(rule) {
  if (!rule) return "24_7";
  const match = HOURS_PRESETS.find((p) => p.rule && p.rule.openMin === rule.openMin && p.rule.closeMin === rule.closeMin && JSON.stringify(p.rule.days) === JSON.stringify(rule.days));
  return match ? match.value : "custom";
}

function statusMeta(status) {
  if (status === "verified") return { label: "Verified", tone: "strong" };
  if (status === "disputed") return { label: "Disputed", tone: "alert" };
  if (status === "restricted") return { label: "Resident only", tone: "alert" };
  if (status === "temp_closed") return { label: "Temp closed", tone: "alert" };
  return { label: "Needs review", tone: "neutral" };
}

function directionLabel(gate) {
  if (gate.entryOk && gate.exitOk) return "Entry + Exit";
  if (gate.entryOk) return "Entry only";
  if (gate.exitOk) return "Exit only";
  return "Blocked";
}

function initialFormState(initial) {
  const g = initial || {};
  return {
    label: g.label || "Main visitor gate",
    accessKind: g.accessKind || "guardhouse",
    status: g.status || "verified",
    entryOk: g.entryOk ?? true,
    exitOk: g.exitOk ?? true,
    lat: g.lat != null ? String(g.lat) : "",
    lng: g.lng != null ? String(g.lng) : "",
    laneNote: g.laneNote || "",
    hoursPreset: presetKeyForRule(g.hoursRule || null),
    customHoursRule: g.hoursRule || null,
  };
}

function LoadedGateMap({ coords, onPick }) {
  const { isLoaded, loadError } = useJsApiLoader({ id: "google-map-script", googleMapsApiKey: MAPS_KEY });
  if (loadError) {
    return <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-ink-secondary">Enter or adjust coordinates below (aerial map unavailable).</div>;
  }
  if (!isLoaded) return <div className="grid h-48 place-items-center rounded-sm border-hairline border-zinc-200 bg-zinc-50 text-14 text-ink-secondary">Loading aerial map…</div>;
  const center = coords || DEFAULT_CENTER;
  return (
    <div className="h-56 overflow-hidden rounded-sm border-hairline border-zinc-200">
      <GoogleMap
        mapContainerStyle={{ width: "100%", height: "100%" }}
        center={center}
        zoom={coords ? 18 : 11}
        onClick={(ev) => onPick(ev.latLng.lat(), ev.latLng.lng())}
        options={{ mapTypeId: "hybrid", streetViewControl: false, fullscreenControl: false }}
      >
        {coords && <Marker position={center} draggable onDragEnd={(ev) => onPick(ev.latLng.lat(), ev.latLng.lng())} />}
      </GoogleMap>
    </div>
  );
}

function GateMapPicker({ lat, lng, onPick }) {
  const coords = parseCoords(lat, lng);
  if (!MAPS_KEY) {
    return <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-ink-secondary">Enter or adjust coordinates below (click Open in Maps on any pin to inspect satellite lanes).</div>;
  }
  return <LoadedGateMap coords={coords} onPick={onPick} />;
}

function nextKindPatch(prev, kind) {
  if (kind === "resident_only") return { accessKind: kind, status: "restricted", entryOk: false, exitOk: false };
  const nextStatus = prev.status === "restricted" ? "verified" : prev.status;
  if (kind === "open_exit") return { accessKind: kind, entryOk: false, exitOk: true, status: nextStatus };
  const restoreDirs = prev.accessKind === "resident_only" && !prev.entryOk && !prev.exitOk;
  return { accessKind: kind, status: nextStatus, ...(restoreDirs ? { entryOk: true, exitOk: true } : {}) };
}

function GateEditorForm({ initial, title, busy, error, onSubmit, onCancel }) {
  const [form, setForm] = useState(() => initialFormState(initial));
  const [localError, setLocalError] = useState("");
  const isRes = form.accessKind === "resident_only";
  const update = (patch) => { setLocalError(""); setForm((f) => ({ ...f, ...patch })); };
  const submit = (ev) => {
    ev.preventDefault();
    const coords = parseCoords(form.lat, form.lng);
    if (!coords) { setLocalError("Enter valid non-zero latitude and longitude coordinates."); return; }
    const preset = HOURS_PRESETS.find((p) => p.value === form.hoursPreset);
    onSubmit({
      label: form.label, accessKind: form.accessKind, status: isRes ? "restricted" : form.status,
      entryOk: isRes ? false : form.entryOk, exitOk: isRes ? false : form.exitOk,
      lat: coords.lat, lng: coords.lng, laneNote: form.laneNote || null,
      hoursRule: form.hoursPreset === "custom" ? form.customHoursRule : (preset ? preset.rule : null),
    });
  };
  return (
    <form onSubmit={submit} className="mt-2 grid gap-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-3">
      <div className="text-14 font-semibold text-zinc-900">{title}</div>
      <GateMapPicker lat={form.lat} lng={form.lng} onPick={(la, ln) => update({ lat: la.toFixed(6), lng: ln.toFixed(6) })} />
      <div className="grid gap-3 md:grid-cols-3">
        <Field id="gate-label" label="Gate name"><Input value={form.label} onChange={(e) => update({ label: e.target.value })} maxLength={80} required /></Field>
        <Field id="gate-kind" label="Gate type">
          <Select value={form.accessKind} onChange={(e) => update(nextKindPatch(form, e.target.value))}>
            {ACCESS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
        </Field>
        <Field id="gate-hours" label="Vendor / open hours">
          <Select value={form.hoursPreset} onChange={(e) => update({ hoursPreset: e.target.value })}>
            {HOURS_PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            {form.hoursPreset === "custom" && <option value="custom">Keep custom schedule</option>}
          </Select>
        </Field>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <Field id="gate-lat" label="Latitude"><Input value={form.lat} onChange={(e) => update({ lat: e.target.value })} placeholder="27.451200" required /></Field>
        <Field id="gate-lng" label="Longitude"><Input value={form.lng} onChange={(e) => update({ lng: e.target.value })} placeholder="-82.411200" required /></Field>
        <Field id="gate-lane" label="Lane note (no keypad codes)"><Input value={form.laneNote} onChange={(e) => update({ laneNote: e.target.value })} maxLength={240} placeholder="Right visitor lane at guardhouse" /></Field>
      </div>
      {!isRes && (
        <div className="flex flex-wrap items-end gap-4">
          <div className="w-full sm:w-56">
            <Field id="gate-status" label="Status">
              <Select value={form.status} onChange={(e) => update({ status: e.target.value })}>
                {EDIT_STATUS_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </Select>
            </Field>
          </div>
          <Checkbox id="gate-entry-ok" label="Allow visitor entry" checked={form.entryOk} onChange={(e) => update({ entryOk: e.target.checked })} />
          <Checkbox id="gate-exit-ok" label="Allow visitor exit" checked={form.exitOk} onChange={(e) => update({ exitOk: e.target.checked })} />
        </div>
      )}
      {(localError || error) && <ActionFeedback error>{localError || error}</ActionFeedback>}
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        <Button type="submit" className="w-full sm:w-auto" disabled={busy}>Save gate</Button>
        <Button variant="ghost" className="w-full sm:w-auto" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function GateRow({ gate, busy, editing, editError, onVerify, onMarkExit, onMarkResident, onStartEdit, onCancelEdit, onSaveEdit, onDelete }) {
  if (editing) {
    return <GateEditorForm initial={gate} title={`Edit ${gate.label}`} busy={busy} error={editError} onSubmit={onSaveEdit} onCancel={onCancelEdit} />;
  }
  const st = statusMeta(gate.status);
  const wait = fmtWait(gate.medianDwellSec);
  const canVerify = gate.accessKind !== "resident_only" && gate.status !== "verified";
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${gate.lat},${gate.lng}`)}`;
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 rounded-sm border-hairline border-zinc-200 bg-white px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-body font-medium text-zinc-900 break-words">{gate.label}</span>
          <Badge tone={st.tone}>{st.label}</Badge>
          <span className="text-ui-body text-ink-secondary">
            {gate.accessKind === "resident_only" ? "Do not use · Blocked" : `${ACCESS_LABELS[gate.accessKind] || gate.accessKind} · ${directionLabel(gate)}`}
          </span>
          {wait && <span className="text-ui-body text-ink-secondary u-nums">· ~{wait} wait</span>}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-body text-ink-secondary u-nums break-words">
          <span>{Number(gate.lat).toFixed(5)}, {Number(gate.lng).toFixed(5)}</span>
          <a href={mapsUrl} target="_blank" rel="noreferrer" className="text-zinc-900 underline underline-offset-2">Open in Maps</a>
          {gate.observedDays > 0 && <span>· Seen {gate.observedDays} {gate.observedDays === 1 ? "day" : "days"}</span>}
          {gate.laneNote && <span>· {gate.laneNote}</span>}
        </div>
      </div>
      <div className="flex min-w-0 items-center max-sm:w-full gap-2 u-mobile-slider u-action-row md:flex-wrap">
        {canVerify && <Button disabled={busy} onClick={() => onVerify(gate)}>Verify</Button>}
        {gate.entryOk && gate.accessKind !== "resident_only" && <Button disabled={busy} onClick={() => onMarkExit(gate)}>Exit only</Button>}
        {gate.accessKind !== "resident_only" && <Button disabled={busy} onClick={() => onMarkResident(gate)}>Resident only</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => onStartEdit(gate)}>Edit pin</Button>
        <Button variant="ghost" disabled={busy} onClick={() => onDelete(gate)}>Delete</Button>
      </div>
    </div>
  );
}

function SummaryCards({ coverage, slowest, busy, onScan, onPickCommunity }) {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <Card>
        <CardBody>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-ui-body font-semibold text-zinc-900">Next 14 days gate coverage</div>
            <Button disabled={busy} onClick={onScan}>Scan van GPS tracks</Button>
          </div>
          {coverage ? (
            <div className="mt-1.5 text-ui-body text-ink-secondary u-nums">
              {coverage.verifiedVisits} of {coverage.gatedVisits} upcoming gated stops have a verified entrance.
              {coverage.unverifiedCommunities?.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {coverage.unverifiedCommunities.slice(0, 6).map((c) => (
                    <button key={c.id} type="button" onClick={() => onPickCommunity(c.name)} className="rounded-sm border-hairline border-zinc-300 bg-zinc-50 px-2 py-1 text-ui-body text-zinc-900 cursor-pointer">
                      {c.name} ({c.visitCount})
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : <div className="mt-1.5 text-ui-body text-ink-secondary">Loading upcoming coverage…</div>}
        </CardBody>
      </Card>
      <Card>
        <CardBody>
          <div className="text-ui-body font-semibold text-zinc-900">Slowest guardhouses (for dispatch buffers)</div>
          {slowest.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-ui-body text-ink-secondary u-nums">
              {slowest.slice(0, 10).map((g) => (
                <button key={g.id} type="button" onClick={() => onPickCommunity(g.name)} className="border-0 bg-transparent p-0 text-left text-ui-body text-zinc-900 underline underline-offset-2 cursor-pointer">
                  {g.name} ({fmtWait(g.medianDwellSec)})
                </button>
              ))}
            </div>
          ) : <div className="mt-1.5 text-ui-body text-ink-secondary">Scan van GPS tracks to rank guardhouse wait times.</div>}
        </CardBody>
      </Card>
    </div>
  );
}

function CommunityCard({ community, busy, adding, editingId, formError, onStartAdd, onCancelAdd, onSubmitAdd, onStartEdit, onCancelEdit, onPatchGate, onDeleteGate }) {
  return (
    <Card>
      <CardBody>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="text-ui-body font-medium text-zinc-900 break-words">{community.name}</span>
            {community.county && <span className="ml-2 text-ui-body text-ink-secondary">{community.county}</span>}
          </div>
          <Button disabled={busy} onClick={() => onStartAdd(community.id)}>Add gate</Button>
        </div>
        {adding && (
          <GateEditorForm title={`Add gate for ${community.name}`} busy={busy} error={formError} onCancel={onCancelAdd} onSubmit={(body) => onSubmitAdd(community, body)} />
        )}
        <div className="mt-2 grid grid-cols-1 gap-2">
          {community.gates.length === 0 && <div className="text-ui-body text-ink-secondary">No entrance or exit pins yet.</div>}
          {community.gates.map((g) => (
            <GateRow
              key={g.id} gate={g} busy={busy} editing={editingId === g.id} editError={editingId === g.id ? formError : ""}
              onStartEdit={onStartEdit} onCancelEdit={onCancelEdit}
              onVerify={(row) => onPatchGate(row.id, { status: "verified" }, `Verified ${row.label}.`)}
              onMarkExit={(row) => onPatchGate(row.id, { accessKind: "open_exit", entryOk: false, exitOk: true, status: "verified" }, `Marked ${row.label} exit-only.`)}
              onMarkResident={(row) => onPatchGate(row.id, { accessKind: "resident_only", status: "restricted", entryOk: false, exitOk: false }, `Blocked ${row.label} as resident-only.`)}
              onSaveEdit={(body) => onPatchGate(g.id, body, `Saved ${body.label}.`)}
              onDelete={(row) => onDeleteGate(row)}
            />
          ))}
        </div>
      </CardBody>
    </Card>
  );
}

function FilterBar({ q, status, onQ, onStatus }) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 basis-56">
        <SearchInput id="cg-search" aria-label="Search" value={q} onChange={(e) => onQ(e.target.value)} />
      </div>
      <div className="w-full sm:w-48">
        <Field id="cg-status" label="Gate status">
          <Select value={status} onChange={(e) => onStatus(e.target.value)}>
            {STATUS_FILTERS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
          </Select>
        </Field>
      </div>
    </div>
  );
}

export default function CommunityGatesPanel() {
  const { ask, dialog } = useAdminDialogs();
  const [communities, setCommunities] = useState([]);
  const [slowest, setSlowest] = useState([]);
  const [coverage, setCoverage] = useState(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState("");
  const [addingNbId, setAddingNbId] = useState("");
  const [formError, setFormError] = useState("");
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true); setError("");
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (status) params.set("status", status);
      const data = await apiJson(`/admin/community-gates?${params.toString()}`);
      if (seq !== reqSeq.current) return;
      setCommunities(data.communities || []);
      setSlowest(data.slowestGuardhouses || []);
      setCoverage(data.coverage || null);
    } catch (err) {
      if (seq === reqSeq.current) setError(err.message || "Could not load community gates");
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [q, status]);

  useEffect(() => { load(); }, [load]);
  const loadRef = useRef(load); loadRef.current = load;
  const runMutation = async (fn, okText) => {
    setBusy(true); setFormError(""); setNotice(""); setError("");
    try {
      const res = await fn();
      setEditingId(""); setAddingNbId("");
      setNotice(typeof okText === "function" ? okText(res) : okText);
      await loadRef.current();
    } catch (err) {
      setFormError(err.message || "Could not save gate change");
    } finally { setBusy(false); }
  };

  const scanGps = () => runMutation(
    () => apiJson("/admin/community-gates/mine", { method: "POST", body: JSON.stringify({ dryRun: false, lookbackDays: 210 }) }),
    (r) => `Scanned ${r.tripsScanned || 0} van trips: ${r.gatesInserted || 0} new candidate gates, ${r.gatesUpdated || 0} updated, ${r.tracksSaved || 0} inside tracks saved.`,
  );
  const patchGate = (id, body, okText) => runMutation(() => apiJson(`/admin/community-gates/gates/${id}`, { method: "PATCH", body: JSON.stringify(body) }), okText);
  const addGate = (nb, body) => runMutation(() => apiJson(`/admin/community-gates/neighborhoods/${nb.id}/gates`, { method: "POST", body: JSON.stringify(body) }), `Added gate for ${nb.name}.`);
  const deleteGate = async (row) => (await ask(`Delete ${row.label}?`, { confirmLabel: "Delete gate" })) &&
    runMutation(() => apiJson(`/admin/community-gates/gates/${row.id}`, { method: "DELETE" }), `Deleted ${row.label}.`);

  return (
    <div className="grid grid-cols-1 gap-3">
      {dialog}
      <SummaryCards coverage={coverage} slowest={slowest} busy={busy} onScan={scanGps} onPickCommunity={setQ} />
      <FilterBar q={q} status={status} onQ={setQ} onStatus={setStatus} />
      {notice && <ActionFeedback>{notice}</ActionFeedback>}
      {(error || (formError && !editingId && !addingNbId)) && <ActionFeedback error>{error || formError}</ActionFeedback>}
      {loading && <div className="text-14 text-ink-secondary">Loading community gates…</div>}
      {!loading && !error && communities.length === 0 && (
        <div className="rounded-sm border-hairline border-zinc-200 bg-white px-3 py-4 text-14 text-ink-secondary">No communities match this filter.</div>
      )}
      {communities.map((c) => (
        <CommunityCard
          key={c.id} community={c} busy={busy} adding={addingNbId === c.id} editingId={editingId} formError={formError}
          onStartAdd={(id) => { setEditingId(""); setFormError(""); setAddingNbId(id); }}
          onCancelAdd={() => { setAddingNbId(""); setFormError(""); }}
          onSubmitAdd={addGate}
          onStartEdit={(row) => { setAddingNbId(""); setFormError(""); setEditingId(row.id); }}
          onCancelEdit={() => { setEditingId(""); setFormError(""); }}
          onPatchGate={patchGate}
          onDeleteGate={deleteGate}
        />
      ))}
    </div>
  );
}
