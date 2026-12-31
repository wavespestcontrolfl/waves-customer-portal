// admin-ui-standard: v1
import { useCallback, useEffect, useState } from "react";
import { ActionFeedback, Card, CardHeader, CardTitle, Table, TBody, TD, TH, THead, TR, UiSurface } from "../../components/ui";
import { requestReason } from "../../lib/requestReason";

// Territories read-out (owner 2026-10-30, Waves Territory Map build 3): stops a week per
// technician and area, booked over the next 4 weeks and done over the last 4, so the re-cut
// rule is a number on the Team tab. Read only.
const API_BASE = import.meta.env.VITE_API_URL || "/api";

const perWeek = (count, weeks) => (weeks > 0 ? (count / weeks).toFixed(1) : "0.0");

// One block per technician (unassigned last), its areas in the server's order, then a total when it has more than one.
function groupByTechnician(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.technicianId || "unassigned";
    if (!groups.has(key)) groups.set(key, { key, name: row.technicianName || "No technician", rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()].sort((a, b) => (a.key === "unassigned") - (b.key === "unassigned"));
}

export default function TerritoryReadoutCard() {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    let live = true;
    setFailed(false);
    fetch(`${API_BASE}/admin/timetracking/territory-readout`, {
      headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}` },
    })
      .then((r) => {
        if (!r.ok) throw new Error(requestReason("", r.status));
        return r.json();
      })
      .then((body) => { if (live) setData(body); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, []);
  useEffect(() => load(), [load]);

  const weeks = data?.weeks || 4;
  const rows = Array.isArray(data?.rows) ? data.rows : null;
  // Three columns fit a phone: each technician heads its rows, the areas under it, then its total.
  return (
    <UiSurface density="comfortable">
      <Card role="region" aria-label="Territories" className="min-w-0 overflow-hidden">
        <CardHeader>
          <CardTitle className="m-0">Territories, stops a week</CardTitle>
        </CardHeader>
        {failed && <div className="px-4 py-3"><ActionFeedback error onRetry={load}>Could not load territories.</ActionFeedback></div>}
        {!failed && !rows && <p role="status" className="m-0 px-4 py-3 text-ui-body text-ink-secondary">Loading…</p>}
        {rows && rows.length === 0 && <p className="m-0 px-4 py-3 text-ui-body text-ink-secondary">No stops in these weeks.</p>}
        {rows && rows.length > 0 && (
          <Table aria-label="Stops a week by area">
            <THead>
              <TR>
                <TH>Area</TH>
                <TH align="right">Next {weeks} weeks</TH>
                <TH align="right">Last {weeks} weeks</TH>
              </TR>
            </THead>
            {groupByTechnician(rows).map((group) => {
              const booked = group.rows.reduce((n, r) => n + r.booked, 0);
              const done = group.rows.reduce((n, r) => n + r.done, 0);
              return (
                <TBody key={group.key}>
                  <TR>
                    <TH scope="rowgroup" colSpan={3}><span className="font-semibold text-ink-primary">{group.name}</span></TH>
                  </TR>
                  {group.rows.map((row) => (
                    <TR key={row.area || "none"}>
                      <TD>{row.areaLabel || "No area (ZIP outside the map)"}</TD>
                      <TD nums align="right">{perWeek(row.booked, weeks)}</TD>
                      <TD nums align="right">{perWeek(row.done, weeks)}</TD>
                    </TR>
                  ))}
                  {group.rows.length > 1 && <TR className="font-semibold">
                    <TD>Total</TD>
                    <TD nums align="right">{perWeek(booked, weeks)}</TD>
                    <TD nums align="right">{perWeek(done, weeks)}</TD>
                  </TR>}
                </TBody>
              );
            })}
          </Table>
        )}
      </Card>
    </UiSurface>
  );
}
