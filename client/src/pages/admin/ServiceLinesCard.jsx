// admin-ui-standard: v1
import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardBody, CardFooter, CardHeader, CardTitle, Select, UiSurface } from "../../components/ui";
import { requestReason } from "../../lib/requestReason";

// Service lines (GATE_SERVICE_LINE_MAP=shadow|live, owner 2026-10-25 / 2026-10-30): which
// technician is the home tech and which covers the gaps for each service line. In shadow,
// saving this changes no booking (the booking choice points only log what the map would
// pick); in live, new bookings for a line go to its home tech, else its gap tech. The
// Team tab renders this card only while the server marks the roster response
// `serviceLinesEnabled`; the line read says which mode it is (`mode`).
const API_BASE = import.meta.env.VITE_API_URL || "/api";

export const SERVICE_LINES = [
  { key: "general", label: "General pest" },
  { key: "mosquito", label: "Mosquito" },
  { key: "lawn", label: "Lawn / tree & shrub" },
  { key: "rodent", label: "Rodent trapping & bait" },
  { key: "exclusion", label: "Rodent exclusion & inspection" },
  { key: "termite", label: "Termite / WDO" },
];

function lineFetch(path, opts = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...opts.headers,
    },
  }).then(async (r) => {
    if (!r.ok) {
      const error = new Error(requestReason("", r.status, opts.method));
      error.status = r.status;
      try {
        error.data = typeof r.json === "function" ? await r.json() : null;
      } catch {
        error.data = null;
      }
      throw error;
    }
    return r.json();
  });
}

const PICKS = [
  ["home_technician_id", "Home tech"],
  ["gap_technician_id", "Gap tech"],
];

function techOptions(techs, selectedIds) {
  const wanted = new Set(selectedIds.filter(Boolean));
  return (techs || [])
    .filter((t) => {
      const status = t.employment_status || (t.active ? "active" : "inactive");
      if (wanted.has(t.id)) return true;
      if (status === "prospective") return true;
      if (status === "active") return t.field_dispatchable !== false;
      return false;
    })
    .map((t) => {
      const status = t.employment_status || (t.active ? "active" : "inactive");
      const suffix = status === "prospective" ? " (not started)" : status === "inactive" ? " (inactive)" : "";
      return { id: t.id, label: `${t.name}${suffix}` };
    });
}

export default function ServiceLinesCard({ techs = [], showToast = () => {} }) {
  const [rows, setRows] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState("shadow");

  const load = useCallback(async () => {
    try {
      const res = await lineFetch("/admin/timetracking/service-lines");
      const byLine = new Map((res.lines || []).map((l) => [l.service_category, l]));
      setRows(
        SERVICE_LINES.map(({ key }) => ({
          service_category: key,
          home_technician_id: byLine.get(key)?.home_technician_id || "",
          gap_technician_id: byLine.get(key)?.gap_technician_id || "",
        })),
      );
      setMode(res.mode === "live" ? "live" : "shadow");
      setError("");
    } catch {
      setError("Service lines could not be loaded.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const setField = (key, field, value) =>
    setRows((prev) => prev.map((r) => (r.service_category === key ? { ...r, [field]: value } : r)));

  const duplicateLine = rows?.find(
    (r) => r.home_technician_id && r.gap_technician_id && r.home_technician_id === r.gap_technician_id,
  );

  const save = async () => {
    if (duplicateLine) {
      const lineLabel = SERVICE_LINES.find((l) => l.key === duplicateLine.service_category)?.label || duplicateLine.service_category;
      showToast(`Failed: ${lineLabel} home and gap tech must be different people`);
      return;
    }
    setSaving(true);
    try {
      await lineFetch("/admin/timetracking/service-lines", {
        method: "PUT",
        body: JSON.stringify({
          lines: rows.map((r) => ({
            service_category: r.service_category,
            home_technician_id: r.home_technician_id || null,
            gap_technician_id: r.gap_technician_id || null,
          })),
        }),
      });
      showToast("Service lines saved");
      load();
    } catch (e) {
      showToast("Failed: " + (e?.data?.error || e.message));
    }
    setSaving(false);
  };

  // The pick names show once above the lines. A phone puts each line's name over its two picks; a wider screen puts all three on one row.
  return (
    <UiSurface density="comfortable">
      <Card role="region" aria-label="Service lines">
        <CardHeader className="grid gap-1">
          <CardTitle className="m-0">Service lines</CardTitle>
          <p className="m-0 text-ui-caption text-ink-secondary">
            {mode === "live"
              ? "New bookings for a line go to its home technician, else its gap technician."
              : "Shadow only: saving records what it would pick and changes no booking."}
          </p>
        </CardHeader>
        <CardBody className="grid gap-3">
          {error && <p role="alert" className="m-0 text-ui-body text-alert-fg">{error}</p>}
          {rows && (
            <div aria-hidden="true" className="grid grid-cols-2 gap-2 text-ui-caption text-ink-secondary sm:grid-cols-3">
              <span className="hidden sm:block">Service line</span>
              {PICKS.map(([field, title]) => <span key={field}>{title}</span>)}
            </div>
          )}
          {rows && SERVICE_LINES.map(({ key, label }) => {
            const row = rows.find((r) => r.service_category === key);
            const options = techOptions(techs, [row.home_technician_id, row.gap_technician_id]);
            return (
              <div key={key} role="group" aria-label={label} className="grid grid-cols-2 items-center gap-x-2 gap-y-1 sm:grid-cols-3">
                <p className="col-span-2 m-0 text-ui-body font-medium sm:col-span-1">{label}</p>
                {PICKS.map(([field, title]) => (
                  <Select key={field} aria-label={`${label} ${title}`} value={row[field]} onChange={(e) => setField(key, field, e.target.value)}>
                    <option value="">None</option>
                    {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </Select>
                ))}
              </div>
            );
          })}
          {duplicateLine && (
            <p role="alert" className="m-0 text-ui-body text-alert-fg">Home tech and gap tech on the same service line must be different technicians.</p>
          )}
        </CardBody>
        <CardFooter className="flex justify-end">
          <Button onClick={save} disabled={saving || !rows || !!duplicateLine}>{saving ? "Saving…" : "Save"}</Button>
        </CardFooter>
      </Card>
    </UiSurface>
  );
}
