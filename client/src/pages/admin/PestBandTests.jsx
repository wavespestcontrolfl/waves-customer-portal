import { useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Card, Field, Input, Select, useConfirmDialog } from "../../components/ui";
import { formatETDate } from "../../lib/timezone";
// Water tests of a backpack on the 6 ft outside pest band, one per nozzle, pressure and technician (owner 2026-12-23). They set the
// Crosscheck mix on pest visits (server/services/pest-band-sprayer.js); the general calibration above is not used for it.

const EMPTY = { test_area_sqft: "", captured_gallons: "", nozzle_name: "", pressure_setting: "", technician_id: "" };
const galPer1000 = ({ test_area_sqft: area, captured_gallons: gallons }) => (Number(area) > 0 && Number(gallons) > 0 ? Math.round((Number(gallons) / Number(area)) * 1e6) / 1000 : null);

function TestRow({ test, readOnly, busy, onRemove }) {
  const setup = [test.nozzle_name, test.pressure_setting, test.technician_name || "Every technician", formatETDate(test.tested_at)];
  return (
    <div className="flex items-center justify-between gap-3 border-t border-zinc-200 py-2">
      <div className="min-w-0 break-words text-14">
        <div className="font-medium">{Number(test.gal_per_1000)} gal per 1,000 sq ft</div>
        <div className="text-ink-secondary">{setup.join(" · ")}</div>
      </div>
      {!readOnly && <Button type="button" variant="ghost" className="min-h-11 min-w-11" disabled={busy} onClick={() => onRemove(test)}>Remove</Button>}
    </div>
  );
}

function TestForm({ technicians, busy, onSave }) {
  const [form, setForm] = useState(EMPTY);
  const field = (key) => ({ value: form[key], disabled: busy, onChange: (event) => setForm({ ...form, [key]: event.target.value }) });
  const result = galPer1000(form);
  const ready = result != null && form.nozzle_name.trim() && form.pressure_setting.trim();
  const save = async () => { if (await onSave(form)) setForm(EMPTY); };
  return (
    <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
      <Field label="Square feet sprayed"><Input type="number" inputMode="decimal" placeholder="e.g. 1000" {...field("test_area_sqft")} /></Field>
      <Field label="Gallons used"><Input type="number" inputMode="decimal" step="0.01" placeholder="e.g. 1.5" {...field("captured_gallons")} /></Field>
      <Field label="Nozzle"><Input maxLength={80} {...field("nozzle_name")} /></Field>
      <Field label="Pressure setting"><Input maxLength={80} {...field("pressure_setting")} /></Field>
      <Field label="Technician">
        <Select {...field("technician_id")}>
          <option value="">Every technician</option>
          {technicians.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select>
      </Field>
      <div className="self-center text-14" role="status">{result == null ? "" : `${result} gal per 1,000 sq ft`}</div>
      <Button type="button" variant="primary" className="min-h-11 md:col-span-2" disabled={!ready || busy} loading={busy} onClick={save}>Save pest band test</Button>
    </div>
  );
}

function SystemTests({ systemId, initialTests, readOnly, request }) {
  const [tests, setTests] = useState(initialTests);
  const [technicians, setTechnicians] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const working = useRef(false);
  const [confirm, confirmDialog] = useConfirmDialog();
  useEffect(() => {
    if (readOnly) return;
    request("/admin/dispatch/technicians").then((body) => setTechnicians(body.technicians || [])).catch((err) => setError(`Could not load technicians: ${err.message}`));
  }, [readOnly, request]);
  const run = async (work) => {
    if (working.current) return false;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const save = (form) => run(async () => {
    const body = await request(`/admin/equipment-systems/${systemId}/method-tests`, { method: "POST", body: JSON.stringify(form) });
    setTests(body.method_tests);
  });
  const remove = async (test) => {
    if (!(await confirm("Remove this test? With no other test, pest visits go back to the full Crosscheck mix.", { confirmLabel: "Remove test" }))) return;
    await run(async () => {
      await request(`/admin/equipment-systems/method-tests/${test.id}/retire`, { method: "POST" });
      setTests((rows) => rows.filter((row) => row.id !== test.id));
    });
  };
  return (
    <Card className="mb-4 p-4">
      <div className="text-14 font-medium">Pest band test (6 ft outside)</div>
      <div className="mb-3 text-14 text-ink-secondary">Target 1.5 gal per 1,000 sq ft. Test with water. Over 1.6, the app lowers the Crosscheck mix to stay on the label.</div>
      {tests.map((test) => <TestRow key={test.id} test={test} readOnly={readOnly} busy={busy} onRemove={remove} />)}
      {!tests.length && <div className="text-14">Not tested yet. Pest visits use the target.</div>}
      {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
      {!readOnly && <TestForm technicians={technicians} busy={busy} onSave={save} />}
      {confirmDialog}
    </Card>
  );
}

/** `detail`: the picked sprayer as GET /admin/equipment-systems/:id answers it. Only a backpack sprays the pest band. */
export default function PestBandTests({ detail, readOnly, request }) {
  const system = detail?.system;
  if (system?.system_type !== "backpack") return null;
  return <SystemTests key={system.id} systemId={system.id} initialTests={detail.method_tests || []} readOnly={readOnly} request={request} />;
}
