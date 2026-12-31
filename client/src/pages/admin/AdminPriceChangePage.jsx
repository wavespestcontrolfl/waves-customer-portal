// admin-ui-standard: v1
// /admin/pricing-logic?area=notices — the price-change notice workflow (owner
// policy 2026-07-12: no renewal notices for the no-term recurring service; a
// price change gets a formal 30+ day advance notice instead).
//
// Preview shows the LIVE per-customer current → new price list. Send opens a
// confirm step, and the server re-derives the list and refuses on drift. The
// preview snapshot carries the parameters it was computed with, so the confirm
// sends exactly what was previewed, never the live form state. Sends NOTICES
// only: it never touches monthly_rate.
import { useEffect, useRef, useState } from "react";
import { addETDays, etDateString, formatETDateOnly } from "../../lib/timezone";
import {
  ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle,
  Field, Input, Select, Table, TBody, TD, TH, THead, TR,
} from "../../components/ui";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(requestReason(data?.error, r.status, options.method));
    return data;
  });
}

const LOCATION_OPTIONS = [
  { value: "", label: "All locations" },
  { value: "bradenton", label: "Bradenton / Lakewood Ranch" },
  { value: "parrish", label: "Parrish" },
  { value: "sarasota", label: "Sarasota" },
  { value: "venice", label: "Venice" },
];

// The server refuses a date under 30 Eastern days out (price-change-notices.js).
const MIN_NOTICE_DAYS = 30;
const dateFromToday = (days) => etDateString(addETDays(new Date(), days));
const showDate = (date) => formatETDateOnly(date, { month: "short", day: "numeric", year: "numeric" });
const showNotices = (count) => `${count} price notice${count === 1 ? "" : "s"}`;
const showChange = ({ type, value }) => {
  const size = Math.abs(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `${value < 0 ? "-" : "+"}${type === "percent" ? `${size}%` : `$${size} a month`}`;
};
const showReach = ({ hasEmail, hasPhone }) => {
  if (hasEmail && hasPhone) return "Email and text";
  if (hasEmail) return "Email";
  return hasPhone ? "Text" : "Cannot be reached";
};

function ConfirmSend({ preview, open, sending, onClose, onSend }) {
  const reach = preview.rows.map(showReach);
  const facts = [
    ["Location", LOCATION_OPTIONS.find(({ value }) => value === preview.locationId)?.label],
    ["Change", showChange(preview.increase)],
    ["Effective", showDate(preview.effectiveDate)],
    ...["Email and text", "Email", "Text", "Cannot be reached"]
      .map((label) => [label, reach.filter((value) => value === label).length])
      .filter(([, count]) => count > 0),
  ];
  return <Dialog open={open} onClose={onClose} size="sm">
    <DialogHeader><DialogTitle>Send {showNotices(preview.count)}?</DialogTitle></DialogHeader>
    <DialogBody className="space-y-3">
      <dl className="m-0 space-y-2">{facts.map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt className="text-ink-secondary">{label}</dt><dd className="m-0 text-right u-nums">{value}</dd></div>)}</dl>
      <p className="m-0">This sends notices only. It does not change any customer&apos;s rate.</p>
    </DialogBody>
    <DialogFooter className="grid grid-cols-2 gap-2">
      <Button variant="ghost" className="w-full" onClick={onClose} disabled={sending}>Cancel</Button>
      <Button className="w-full" onClick={onSend} loading={sending}>Send notices</Button>
    </DialogFooter>
  </Dialog>;
}

// Why this list cannot be sent as it stands; empty when it can.
function previewProblem(preview) {
  if (preview.count === 0) return "No matching recurring customers.";
  if (preview.overCap) return "This list is too long for one batch. Choose one location.";
  if (preview.invalidCount > 0) return `${preview.invalidCount} customer(s) would go to $0 or below. Change the amount.`;
  return "";
}

export default function AdminPriceChangePage() {
  const [locationId, setLocationId] = useState("");
  const [incType, setIncType] = useState("amount");
  const [incValue, setIncValue] = useState("");
  const [effectiveDate, setEffectiveDate] = useState(() => dateFromToday(35));
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);
  const [sent, setSent] = useState(0); // sent amounts are no longer unsaved work, so the boxes start over
  const previewSeq = useRef(0);

  // Any parameter change invalidates the preview — the confirm only arms
  // against the exact list the operator just saw.
  useEffect(() => {
    previewSeq.current += 1;
    setPreview(null);
    setResult(null);
  }, [locationId, incType, incValue, effectiveDate]);

  const increase = { type: incType, value: Number(incValue) };
  const earliest = dateFromToday(MIN_NOTICE_DAYS);
  const tooSoon = effectiveDate !== "" && effectiveDate < earliest;
  const paramsValid = Number.isFinite(increase.value) && increase.value !== 0 && effectiveDate !== "" && !tooSoon;
  const problem = preview ? previewProblem(preview) : "";

  const runPreview = async () => {
    if (previewing || !paramsValid) return;
    const requestId = ++previewSeq.current;
    setPreviewing(true);
    setPreview(null);
    setResult(null);
    try {
      const data = await adminFetch("/admin/price-change/preview", {
        method: "POST",
        body: JSON.stringify({ locationId: locationId || undefined, increase }),
      });
      if (previewSeq.current === requestId) setPreview({ ...data, locationId, increase, effectiveDate });
    } catch (e) {
      if (previewSeq.current === requestId) setResult({ ok: false, text: "Preview failed: " + e.message });
    } finally {
      // Always clear the spinner — a parameter change mid-flight bumps
      // previewSeq (invalidating the RESULT), but only one request is ever
      // in flight, so an unconditional clear can't race a newer one. Gating
      // this on requestId left the page stuck on "Building preview…".
      setPreviewing(false);
    }
  };

  const sendNotices = async () => {
    if (!preview || problem || sending) return;
    setSending(true);
    setResult(null);
    try {
      const data = await adminFetch("/admin/price-change/send", {
        method: "POST",
        body: JSON.stringify({
          locationId: preview.locationId || undefined,
          increase: preview.increase,
          effectiveDate: preview.effectiveDate,
          cadenceLabel: "month",
          expectedCount: preview.count,
          expectedDigest: preview.digest,
        }),
      });
      setResult({ ok: data.ok !== false, text: data.message || "Notices sent." });
      if (data.ok !== false) setSent((n) => n + 1);
    } catch (e) {
      setResult({ ok: false, text: e.message });
    } finally {
      // Sent, or refused on drift or policy: either way the next send needs a
      // fresh preview.
      setPreview(null);
      setConfirming(false);
      setSending(false);
    }
  };

  return (
    <div className="space-y-5">
      <Card>
        <CardBody className="space-y-4">
          <div key={sent} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Location">
              <Select value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                {LOCATION_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Field>
            <Field label="Adjustment">
              <Select value={incType} onChange={(e) => setIncType(e.target.value)}>
                <option value="amount">Dollars / month</option>
                <option value="percent">Percent</option>
              </Select>
            </Field>
            <Field label={incType === "percent" ? "Change (%)" : "Change ($ / month)"}>
              <Input type="number" step={incType === "percent" ? "0.5" : "1"} value={incValue} onChange={(e) => setIncValue(e.target.value)} className="u-nums" />
            </Field>
            <Field label="Effective date" error={tooSoon ? `Choose ${showDate(earliest)} or later: notices go out at least ${MIN_NOTICE_DAYS} days ahead.` : undefined}>
              <Input type="date" value={effectiveDate} min={earliest} onChange={(e) => setEffectiveDate(e.target.value)} />
            </Field>
          </div>
          <Button className="w-full sm:w-auto" onClick={runPreview} disabled={!paramsValid} loading={previewing}>{previewing ? "Building preview…" : "Preview customers"}</Button>
          {problem && <ActionFeedback error={preview.count > 0}>{problem}</ActionFeedback>}
          {result && <ActionFeedback error={!result.ok}>{result.text}</ActionFeedback>}
        </CardBody>
      </Card>

      {preview?.count > 0 && (
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="text-16">{preview.count} customer{preview.count === 1 ? "" : "s"}</CardTitle>
            {!problem && <Button className="w-full sm:w-auto" onClick={() => setConfirming(true)}>Send {showNotices(preview.count)}</Button>}
          </CardHeader>
          <CardBody>
            <Table layout="records" aria-label="Affected customers">
              <THead><TR><TH>Customer</TH><TH align="right">Current</TH><TH align="right">New</TH><TH>Reach</TH></TR></THead>
              <TBody>
                {preview.rows.map((row) => (
                  <TR key={row.customerId}>
                    <TD className="font-medium">{row.name}</TD>
                    <TD data-label="Current" align="right" nums>{row.current}/mo</TD>
                    <TD data-label="New" align="right" nums className="font-medium">{row.next}/mo</TD>
                    <TD data-label="Reach">{showReach(row)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardBody>
        </Card>
      )}
      {preview && <ConfirmSend preview={preview} open={confirming} sending={sending} onClose={() => { if (!sending) setConfirming(false); }} onSend={sendNotices} />}
    </div>
  );
}
