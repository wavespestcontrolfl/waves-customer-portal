// admin-ui-standard: v1
import { useState } from "react";
import { Field, Input, UiSurface } from "../../../components/ui";
import { fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";

const DASH = "—";
const WEEKS_A_MONTH = 52 / 12;
const num = (value) => (value === "" || value == null || !Number.isFinite(Number(value)) ? null : Number(value));
const asField = (value, places = 0) => (value == null ? "" : String(Number(Number(value).toFixed(places))));

// Open stops over the next 4 weeks, and how many plan customers would fill them for a year. Null when an entry is missing.
export function fillRoute({ routeDays, stopsPerDay, booked, visitsPerYear }) {
  if ([routeDays, stopsPerDay, booked].some((n) => n == null)) return { open: null, customers: null };
  const open = Math.max(0, Math.round(routeDays * stopsPerDay - booked));
  return { open, customers: visitsPerYear > 0 ? Math.ceil((open * 13) / visitsPerYear) : null };
}

// Stops a hire must do for the work to pay for the wage and the truck. A stop leaves its revenue less products: the drive is
// inside the paid hours and the truck, so it is not taken off twice. Null when an entry is missing or a stop leaves nothing.
export function hireBreakEven({ hourlyCost, hoursPerWeek, truckMonthly, revenuePerStop, productsPerStop }) {
  if ([hourlyCost, hoursPerWeek, truckMonthly, revenuePerStop, productsPerStop].some((n) => n == null)) return { perMonth: null, perDay: null };
  const left = revenuePerStop - productsPerStop;
  if (left <= 0) return { perMonth: null, perDay: null };
  const cost = hourlyCost * hoursPerWeek * WEEKS_A_MONTH + truckMonthly;
  return { cost, perMonth: Math.ceil(cost / left), perDay: Math.ceil((cost / left / (5 * WEEKS_A_MONTH)) * 10) / 10 };
}

function Calculator({ title, fields, start, results }) {
  const [edits, setEdits] = useState({});
  const values = { ...start, ...edits };
  const entered = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, num(value)]));
  return (
    <section aria-label={title} className="min-w-0">
      <h4 className="m-0 mb-3 text-16 font-medium text-[var(--waves-navy)]">{title}</h4>
      <div className="grid grid-cols-2 gap-3">
        {fields.map(([key, label]) => (
          <Field key={key} label={label}>
            <Input type="number" min="0" step="any" inputMode="decimal" value={values[key]}
              onChange={(event) => setEdits((prev) => ({ ...prev, [key]: event.target.value }))} />
          </Field>
        ))}
      </div>
      <dl aria-live="polite" className="m-0 mt-4 grid grid-cols-2 gap-3 border-0 border-t border-solid border-[var(--border-default)] pt-3">
        {results(entered).map(([label, value]) => (
          <div key={label}>
            <dt className="text-14 text-[var(--text-secondary)]">{label}</dt>
            <dd className="m-0 u-nums text-20 font-semibold text-[var(--waves-navy)]">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const count = (n) => (n == null ? DASH : fmtInt(n));

// Two what-if sums on the Profit tab. They start from the live route count and costs, every entry can be changed, and
// nothing typed here is saved.
export default function RouteCalculators({ data }) {
  const fill = data?.routeFill || {};
  const hire = data?.hireInputs || {};
  return (
    <UiSurface className="grid gap-6 md:grid-cols-2">
      <Calculator
        title="Fill a route"
        fields={[["routeDays", "Route days, 4 weeks"], ["stopsPerDay", "Stops a day"], ["booked", "Stops booked"], ["visitsPerYear", "Visits a year each"]]}
        start={{ routeDays: asField(fill.routeDaysAvailable), stopsPerDay: asField(fill.stopsPerFullDay), booked: asField(fill.scheduledStops), visitsPerYear: "6" }}
        results={(v) => {
          const { open, customers } = fillRoute(v);
          return [["Open stops, 4 weeks", count(open)], ["Plan customers to fill them", count(customers)]];
        }}
      />
      <Calculator
        title="Hire break-even"
        fields={[["hourlyCost", "Cost an hour ($)"], ["hoursPerWeek", "Hours a week"], ["truckMonthly", "Truck a month ($)"], ["revenuePerStop", "Revenue a stop ($)"], ["productsPerStop", "Products a stop ($)"]]}
        start={{
          hourlyCost: asField(hire.hourlyCost, 2), hoursPerWeek: "40", truckMonthly: asField(hire.truckMonthly),
          revenuePerStop: asField(hire.revenuePerStop, 2), productsPerStop: asField(hire.productsPerStop, 2),
        }}
        results={(v) => {
          const { cost, perMonth, perDay } = hireBreakEven(v);
          return [["Cost a month", cost == null ? DASH : fmtMoney(cost)], ["Stops a month", count(perMonth)], ["Stops a day", perDay == null ? DASH : perDay.toFixed(1)]];
        }}
      />
    </UiSurface>
  );
}
