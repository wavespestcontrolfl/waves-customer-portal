// admin-ui-standard: v1
import React, { useCallback, useEffect, useState } from "react";
import ActionSlider from "../../components/admin/ActionSlider";
import { formatETDateOnly } from "../../lib/timezone";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Select,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../components/ui";
import { requestReason } from "../../lib/requestReason";

// Cost cards (GATE_TECH_COST_RATES). Lives on Settings > Operating costs. The
// server answers { enabled: false } while the gate is off, and then nothing here
// renders. Cards are never edited: a change is a new card with an effective date.
// The Open time panel (GATE_TECH_OPEN_TIME) sits under the cards; its route answers
// 404 while that gate is off, and then the panel renders nothing.

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(requestReason(data?.error, r.status, options.method));
      err.status = r.status;
      throw err;
    }
    return data;
  });
}

const money = (cents) => `$${(Number(cents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plain = (n, places = 2) => (n == null ? "" : String(Number(Number(n).toFixed(places))));
// Dollars always show cents. A per-mile rate keeps up to four places.
const dollars = (amount, places = 2) => `$${Number(amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: places })}`;
const day = (dateOnly) => formatETDateOnly(dateOnly, { month: "short", day: "numeric", year: "numeric" });

const TECH_FIELDS = [
  { key: "paidHoursPerWeek", label: "Paid hours per week", def: "40" },
  { key: "paidHoursPerDay", label: "Paid hours per day", def: "10" },
  { key: "healthMoneyMonthly", label: "Health money per month ($)", def: "0" },
  { key: "retirementPct", label: "Retirement (%)", def: "0" },
  { key: "workersCompPct", label: "Workers' comp (%)", def: "0" },
  { key: "paidDaysOffPerYear", label: "Paid days off per year", def: "0" },
];

const VEHICLE_FIELDS = [
  { key: "lossOfValuePerYear", label: "Loss of value per year ($)" },
  { key: "insurancePerYear", label: "Insurance per year ($)" },
  { key: "loanInterestPerYear", label: "Loan interest per year ($)" },
  { key: "otherFixedPerYear", label: "Other fixed costs per year ($)" },
  { key: "fuelPerMile", label: "Fuel per mile ($)" },
  { key: "upkeepPerMile", label: "Upkeep per mile ($)" },
];

// Blank fields are left out so the server's defaults apply; anything else must be a number.
function numbersFrom(form, fields) {
  const body = {};
  for (const f of fields) {
    const raw = String(form[f.key] ?? "").trim();
    if (raw === "") continue;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) throw new Error(`"${f.label}" must be a number of 0 or more.`);
    body[f.key] = v;
  }
  return body;
}

function BreakdownTable({ rate }) {
  if (!rate) return null;
  if (!rate.ok) {
    const why = {
      no_pay_rate: "This technician has no pay rate on file, so a W-2 card cannot give a cost yet.",
      no_imputed_rate: "The card has no hourly rate.",
      no_worked_hours: "The card leaves no worked hours in the year.",
    }[rate.reason] || "No cost can be worked out from this card.";
    return <p className="text-ui-caption text-ink-secondary">{why} Costing uses the company labor rate for this technician.</p>;
  }
  return (
    <Table layout="records" aria-label="Cost breakdown">
      <THead>
        <TR>
          <TH>Cost line</TH>
          <TH className="text-right">Per year</TH>
          <TH className="text-right">Per paid hour</TH>
          <TH className="text-right">Per worked hour</TH>
        </TR>
      </THead>
      <TBody>
        <TR>
          <TD className="font-medium">Total labor cost</TD>
          <TD data-label="Per year" className="text-right font-medium u-nums">{money(rate.totalPerYearCents)}</TD>
          <TD data-label="Per paid hour" className="text-right font-medium u-nums">{money(rate.laborPerPaidHourCents)}</TD>
          <TD data-label="Per worked hour" className="text-right font-medium u-nums">{money(rate.laborPerWorkedHourCents)}</TD>
        </TR>
        {rate.lines.filter((l) => l.perYearCents !== 0).map((l) => (
          <TR key={l.key}>
            <TD className="max-[1100px]:font-medium">{l.label}</TD>
            <TD data-label="Per year" className="text-right u-nums">{money(l.perYearCents)}</TD>
            <TD data-label="Per paid hour" className="text-right u-nums">{money(l.perPaidHourCents)}</TD>
            <TD data-label="Per worked hour" className="text-right u-nums">{money(l.perWorkedHourCents)}</TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

function VehicleRateLines({ rate }) {
  if (!rate || !rate.ok) return null;
  // The two costs a visit carries first, then what the hourly one comes from. A zero is left out.
  const fixed = rate.fixedPerYearCents > 0;
  const spread = fixed && rate.spreadOverHoursPerYear;
  const rows = [
    rate.perMile > 0 && ["Per mile", dollars(rate.perMile, 4)],
    spread && ["Per worked hour", money(rate.fixedPerWorkedHourCents)],
    fixed && ["Fixed costs per year", money(rate.fixedPerYearCents)],
    spread && ["Worked hours per year", Number(spread).toLocaleString("en-US")],
  ].filter(Boolean);
  return (
    <>
      <dl className="divide-y divide-zinc-200 md:max-w-md">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3 py-3 first:pt-0 last:pb-0">
            <dt className="text-ink-secondary">{label}</dt>
            <dd className="font-medium text-ink-primary u-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {fixed && !spread && <p className="text-ui-body text-ink-secondary">No technician card names this vehicle, so no fixed cost is charged per hour yet.</p>}
    </>
  );
}

function TechnicianCardForm({ tech, vehicles, today, onSaved, onClose }) {
  const [form, setForm] = useState({
    effectiveDate: today,
    kind: "w2",
    hourlyWage: tech.payRate != null ? plain(tech.payRate) : "",
    imputedHourlyRate: "", vehicleEquipmentId: "", note: "",
  });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const set = (key) => (ev) => setForm((f) => ({ ...f, [key]: ev.target.value }));

  const save = async () => {
    setMessage(null);
    let body;
    try {
      body = { effectiveDate: form.effectiveDate, kind: form.kind, ...numbersFrom(form, TECH_FIELDS) };
      if (form.kind === "imputed") {
        const rate = Number(form.imputedHourlyRate);
        if (!(rate > 0)) throw new Error("Enter an hourly rate above zero.");
        body.imputedHourlyRate = rate;
      } else {
        const wage = Number(form.hourlyWage);
        if (!(wage > 0)) throw new Error("Enter the hourly wage.");
        body.hourlyWage = wage;
      }
      if (form.vehicleEquipmentId) body.vehicleEquipmentId = form.vehicleEquipmentId;
      if (form.note.trim()) body.note = form.note.trim();
    } catch (err) {
      setMessage({ text: err.message, error: true });
      return;
    }
    setSaving(true);
    try {
      await adminFetch(`/admin/cost-cards/technicians/${tech.id}`, { method: "POST", body: JSON.stringify(body) });
      await onSaved();
      onClose(true);
    } catch (err) {
      setMessage({ text: err.message || "Could not add the card.", error: true });
    } finally {
      setSaving(false);
    }
  };

  const id = `tech-${tech.id}`;
  return (
    <div role="group" aria-label={`Add card for ${tech.name}`} className="space-y-3">
      <fieldset disabled={saving} className="m-0 grid min-w-0 gap-3 border-0 p-0 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Effective date" id={`${id}-date`}>
          <Input type="date" value={form.effectiveDate} onChange={set("effectiveDate")} />
        </Field>
        <Field label="Kind of card" id={`${id}-kind`}>
          <Select value={form.kind} onChange={set("kind")}>
            <option value="w2">W-2 employee</option>
            <option value="imputed">Stated hourly rate</option>
          </Select>
        </Field>
        {form.kind === "imputed" ? (
          <Field label="Hourly rate ($)" id={`${id}-imputed`}>
            <Input type="number" min="0" step="any" value={form.imputedHourlyRate} onChange={set("imputedHourlyRate")} className="u-nums" />
          </Field>
        ) : (
          <Field label="Hourly wage ($)" id={`${id}-wage`}>
            <Input type="number" min="0" step="any" value={form.hourlyWage} onChange={set("hourlyWage")} className="u-nums" />
          </Field>
        )}
        {TECH_FIELDS.map((f) => (
          <Field label={f.label} id={`${id}-${f.key}`} key={f.key}>
            <Input type="number" min="0" step="any" value={form[f.key] ?? ""} placeholder={f.def} onChange={set(f.key)} className="u-nums" />
          </Field>
        ))}
        <Field label="Vehicle driven" id={`${id}-vehicle`}>
          <Select value={form.vehicleEquipmentId} onChange={set("vehicleEquipmentId")}>
            <option value="">No vehicle</option>
            {vehicles.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </Select>
        </Field>
        <Field label="Note" id={`${id}-note`}>
          <Input value={form.note} maxLength={500} onChange={set("note")} />
        </Field>
      </fieldset>
      {message && <ActionFeedback error={message.error}>{message.text}</ActionFeedback>}
      <ActionSlider label="Card actions" actions={[
        { key: "cancel", label: "Cancel", quiet: true, disabled: saving, onClick: () => onClose(false) },
        { key: "add", label: "Add card", loading: saving, onClick: save },
      ]} />
    </div>
  );
}

function VehicleCardForm({ vehicle, today, onSaved, onClose }) {
  const [form, setForm] = useState({ effectiveDate: today, note: "" });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const set = (key) => (ev) => setForm((f) => ({ ...f, [key]: ev.target.value }));

  const save = async () => {
    setMessage(null);
    let body;
    try {
      body = { effectiveDate: form.effectiveDate, ...numbersFrom(form, VEHICLE_FIELDS) };
      if (form.note.trim()) body.note = form.note.trim();
    } catch (err) {
      setMessage({ text: err.message, error: true });
      return;
    }
    setSaving(true);
    try {
      await adminFetch(`/admin/cost-cards/vehicles/${vehicle.id}`, { method: "POST", body: JSON.stringify(body) });
      await onSaved();
      onClose(true);
    } catch (err) {
      setMessage({ text: err.message || "Could not add the card.", error: true });
    } finally {
      setSaving(false);
    }
  };

  const id = `veh-${vehicle.id}`;
  return (
    <div role="group" aria-label={`Add card for ${vehicle.name}`} className="space-y-3">
      <fieldset disabled={saving} className="m-0 grid min-w-0 gap-3 border-0 p-0 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Effective date" id={`${id}-date`}>
          <Input type="date" value={form.effectiveDate} onChange={set("effectiveDate")} />
        </Field>
        {VEHICLE_FIELDS.map((f) => (
          <Field label={f.label} id={`${id}-${f.key}`} key={f.key}>
            <Input type="number" min="0" step="any" value={form[f.key] ?? ""} placeholder="0" onChange={set(f.key)} className="u-nums" />
          </Field>
        ))}
        <Field label="Note" id={`${id}-note`}>
          <Input value={form.note} maxLength={500} onChange={set("note")} />
        </Field>
      </fieldset>
      {message && <ActionFeedback error={message.error}>{message.text}</ActionFeedback>}
      <ActionSlider label="Card actions" actions={[
        { key: "cancel", label: "Cancel", quiet: true, disabled: saving, onClick: () => onClose(false) },
        { key: "add", label: "Add card", loading: saving, onClick: save },
      ]} />
    </div>
  );
}

function cardSummary(card) {
  const kind = card.kind === "imputed"
    ? `stated rate ${dollars(card.imputedHourlyRate)} an hour`
    : card.hourlyWage != null ? `W-2 at ${dollars(card.hourlyWage)} an hour` : "W-2";
  return `In effect since ${day(card.effectiveDate)}: ${kind}, ${plain(card.paidHoursPerWeek)} paid hours a week, ${plain(card.paidDaysOffPerYear, 1)} paid days off a year.`;
}

// One technician or vehicle: its name, the add form behind "+ Card", then the card in effect (the children).
// With no card and no open form it is its title and that button.
function CostCard({ name, badge, form, children }) {
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  const close = (didAdd) => { setAdding(false); setAdded(didAdd); };
  return (
    <Card>
      <CardHeader className="flex items-center justify-between gap-3 last:border-b-0">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CardTitle>{name}</CardTitle>
          {badge}
        </div>
        {!adding && <Button className="shrink-0" aria-label={`Add card for ${name}`} onClick={() => { setAdded(false); setAdding(true); }}>+ Card</Button>}
      </CardHeader>
      {(adding || added || children) && (
        <CardBody className="space-y-4">
          {added && <ActionFeedback>Card added.</ActionFeedback>}
          {adding && form(close)}
          {children}
        </CardBody>
      )}
    </Card>
  );
}

const hours = (minutes) => String(Math.round((Number(minutes) || 0) / 6) / 10);
const percent = (share) => (share == null ? "" : `${Math.round(share * 1000) / 10}%`);

const LEFT_OUT_TEXT = {
  costed_before_card: "visits costed before the card",
  no_card: "no cost card in effect",
  no_rate: "the card gives no hourly cost",
};

// Open time (GATE_TECH_OPEN_TIME): the paid hours of each technician's finished days that no visit carries.
// `version` changes each time the section reloads (a saved card), so a new or back-dated card shows here too.
function OpenTimePanel({ version }) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    adminFetch("/admin/cost-cards/open-time")
      .then((data) => { if (live) { setReport(data); setError(null); } })
      .catch((err) => {
        if (!live) return;
        if (err.status === 404) { setReport(null); setError(null); } else setError(err.message || "Could not load open time.");
      });
    return () => { live = false; };
  }, [version]);

  if (error) return <ActionFeedback error>{error}</ActionFeedback>;
  if (!report || report.enabled !== true) return null;
  const leftOut = Object.entries(report.leftOut?.byReason || {});

  return (
    <Card data-testid="open-time">
      <CardHeader className="last:border-b-0"><CardTitle>Open time, last 30 days</CardTitle></CardHeader>
      {(report.technicians.length > 0 || leftOut.length > 0) && (
        <CardBody className="space-y-3">
          {report.technicians.length > 0 && (
            <Table layout="records" aria-label="Open time by technician">
              <THead>
                <TR>
                  <TH>Technician</TH>
                  <TH className="text-right">Days</TH>
                  <TH className="text-right">Paid hours</TH>
                  <TH className="text-right">Booked hours (on site + drive)</TH>
                  <TH className="text-right">Open hours</TH>
                  <TH className="text-right">Open cost</TH>
                  <TH className="text-right">Booked share</TH>
                </TR>
              </THead>
              <TBody>
                {report.technicians.map((t) => (
                  <TR key={t.technicianId}>
                    <TD className="max-[1100px]:font-medium">{t.name || "Technician"}</TD>
                    <TD data-label="Days" className="text-right u-nums">{t.days}</TD>
                    <TD data-label="Paid hours" className="text-right u-nums">{hours(t.paidMinutes)}</TD>
                    <TD data-label="Booked hours" className="text-right u-nums">{hours(t.bookedMinutes)}</TD>
                    <TD data-label="Open hours" className="text-right u-nums">{hours(t.openMinutes)}</TD>
                    <TD data-label="Open cost" className="text-right u-nums">{money(t.openCostCents)}</TD>
                    <TD data-label="Booked share" className="text-right u-nums">{percent(t.bookedShare)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
          {leftOut.map(([reason, count]) => (
            <p key={reason} className="text-ui-caption text-ink-secondary">
              {count} {count === 1 ? "day" : "days"} left out: {LEFT_OUT_TEXT[reason] || "not enough data"}.
            </p>
          ))}
        </CardBody>
      )}
    </Card>
  );
}

export default function CostCardsSection() {
  const [data, setData] = useState(null);
  const [rates, setRates] = useState(null);
  const [error, setError] = useState(null);
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    try {
      const cards = await adminFetch("/admin/cost-cards");
      if (!cards || cards.enabled !== true) {
        setData({ enabled: false });
        return;
      }
      const computed = await adminFetch(`/admin/cost-cards/rates?date=${encodeURIComponent(cards.today)}`);
      setData(cards);
      setRates(computed);
      setError(null);
      setVersion((v) => v + 1);
    } catch (err) {
      setError(err.message || "Could not load cost cards.");
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (error) return <ActionFeedback error>{error}</ActionFeedback>;
  if (!data || data.enabled !== true) return null;

  const techRate = (id) => rates?.technicians?.find((t) => t.technicianId === id);
  const vehicleRate = (id) => rates?.vehicles?.find((v) => v.equipmentId === id);

  return (
    <div className="space-y-5" data-testid="cost-cards">
      <Card><CardHeader className="last:border-b-0"><CardTitle>Cost cards</CardTitle></CardHeader></Card>

      {data.technicians.map((tech) => {
        const current = tech.cards.find((c) => c.effectiveDate <= data.today) || null;
        return (
          <CostCard
            key={tech.id}
            name={tech.name}
            badge={tech.payRate != null && Number(tech.payRate) !== Number(current?.hourlyWage ?? NaN)
              && <Badge tone="neutral">Pay rate {dollars(tech.payRate)} an hour</Badge>}
            form={(close) => <TechnicianCardForm tech={tech} vehicles={data.vehicles} today={data.today} onSaved={load} onClose={close} />}
          >
            {current && (
              <>
                <p className="text-ui-body text-ink-secondary">{cardSummary(current)}</p>
                <BreakdownTable rate={techRate(tech.id)} />
              </>
            )}
          </CostCard>
        );
      })}

      {data.vehicles.map((vehicle) => {
        const current = vehicle.cards.find((c) => c.effectiveDate <= data.today) || null;
        return (
          <CostCard
            key={vehicle.id}
            name={vehicle.name}
            form={(close) => <VehicleCardForm vehicle={vehicle} today={data.today} onSaved={load} onClose={close} />}
          >
            {current && (
              <>
                <p className="text-ui-body text-ink-secondary">
                  {`In effect since ${day(current.effectiveDate)}: fuel ${dollars(current.fuelPerMile, 4)} and upkeep ${dollars(current.upkeepPerMile, 4)} per mile.`}
                </p>
                <VehicleRateLines rate={vehicleRate(vehicle.id)} />
              </>
            )}
          </CostCard>
        );
      })}

      <OpenTimePanel version={version} />
    </div>
  );
}
