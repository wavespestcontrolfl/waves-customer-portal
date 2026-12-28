// admin-ui-standard: v1
// What the business costs, from the books (GET /admin/revenue/costs, server/services/book-costs.js). A line opens to its
// charges, and a charge moves to another category. The same lines add up to the Dashboard's EBITDA.
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import KeptRoom from "../../components/KeptRoom";
import SmoothLine from "../../components/dashboard/SmoothLine";
import { BarRow, CHART_BAR, CHART_BAR_SOFT, ChartCard, fmtMonth } from "../../components/dashboard/chartPrimitives";
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Select, buttonStyles, cn } from "../../components/ui";
import { formatETDateOnly } from "../../lib/timezone";
import { RowLink } from "./dashboard/RowLink";
import { costsHead, dollars, leftOutHead, softwareHead } from "./bookCostHeads";

const cents = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

function Charge({ charge, onPick }) {
  return (
    <li>
      <button type="button" onClick={() => onPick(charge)} className="u-focus-ring flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 border-0 bg-transparent p-0 text-left text-14 text-ink-primary">
        <span className="min-w-0 truncate">{charge.name}</span>
        <span className="u-nums shrink-0 text-ink-secondary">{formatETDateOnly(charge.date, { month: "short", day: "numeric" })} · {cents(charge.amount)}</span>
      </button>
    </li>
  );
}

function Jobs({ jobs }) {
  if (jobs.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-x-3 pt-1 text-14 text-ink-secondary">
      {jobs.map((job) => <span key={job.name} className={job.failing ? "text-alert-fg" : undefined}>{job.name}{job.failing ? " failed" : ""}</span>)}
    </div>
  );
}

function Line({ line, most, lead, open, onToggle, onPick }) {
  const bar = (
    <BarRow label={line.label} thick value={<span className="font-medium text-zinc-900">{dollars(line.amount)}</span>} share={(line.amount / most) * 100} color={lead ? CHART_BAR : CHART_BAR_SOFT} />
  );
  // Card fees and payroll are not booked charge by charge.
  if (line.charges.length === 0) return <li className="py-2 pr-7">{bar}</li>;
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={onToggle} className="u-focus-ring flex min-h-11 w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-0 py-2 text-left">
        <span className="min-w-0 flex-1">{bar}</span>
        <ChevronDown size={20} aria-hidden className={cn("shrink-0 text-ink-secondary", open && "rotate-180")} />
      </button>
      {open && (
        <div className="border-0 border-l border-solid border-[var(--border-default)] pb-2 pl-3">
          <Jobs jobs={line.jobs} />
          <ul className="m-0 list-none p-0">{line.charges.map((charge) => <Charge key={charge.id} charge={charge} onPick={onPick} />)}</ul>
        </div>
      )}
    </li>
  );
}

function Lines({ lines, onPick }) {
  const [open, setOpen] = useState(null);
  const most = Math.max(1, ...lines.map((line) => line.amount));
  return (
    <ul className="m-0 list-none p-0">
      {lines.map((line) => (
        <Line key={line.key} line={line} most={most} lead={line.amount === most} open={open === line.key} onToggle={() => setOpen(open === line.key ? null : line.key)} onPick={onPick} />
      ))}
    </ul>
  );
}

// Pay runs and the equipment list work these two out, so no charge moves into them.
const movable = (category) => category.irsLine !== "13" && !category.name.startsWith("Payroll (");

function MoveCharge({ charge, api, onClose, onMoved }) {
  const [categories, setCategories] = useState(null);
  const [categoryId, setCategoryId] = useState(charge.categoryId || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => {
    api("/admin/tax/expense-categories").then((data) => setCategories(data.categories.filter(movable))).catch((err) => setError(err.message));
  }, [api]);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/tax/expenses/${charge.id}`, { method: "PATCH", body: JSON.stringify({ categoryId }) });
      onMoved();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  };
  return (
    <Dialog open size="sm" onClose={onClose}>
      <DialogHeader onClose={onClose}><DialogTitle>{charge.name}</DialogTitle></DialogHeader>
      <DialogBody>
        {error && <ActionFeedback error className="mb-3">{error}</ActionFeedback>}
        <div className="mb-3 text-14 text-ink-secondary u-nums">{formatETDateOnly(charge.date, { month: "short", day: "numeric", year: "numeric" })} · {cents(charge.amount)}</div>
        <Field label="Category">
          <Select value={categoryId} disabled={!categories || saving} onChange={(event) => setCategoryId(event.target.value)}>
            {!charge.categoryId && <option value="">Uncategorized</option>}
            {(categories || []).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
          </Select>
        </Field>
      </DialogBody>
      <DialogFooter>
        <Button onClick={save} loading={saving} disabled={!categories || !categoryId || categoryId === charge.categoryId}>Move</Button>
      </DialogFooter>
    </Dialog>
  );
}

const softwarePoints = (months) => months.map(({ month, amount }) => ({
  key: month, name: fmtMonth(month), label: formatETDateOnly(`${month}-01`, { month: "narrow" }), value: amount, text: dollars(amount),
}));

export default function BookCostsSection({ api }) {
  const [params, setParams] = useSearchParams();
  const month = params.get("month") || "";
  const [costs, setCosts] = useState(null);
  const [error, setError] = useState(null);
  const [charge, setCharge] = useState(null);
  const latest = useRef(0); // picking another month drops the answer still on its way
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setError(null);
    try {
      const books = await api(`/admin/revenue/costs${month ? `?month=${month}` : ""}`);
      if (mine === latest.current) setCosts(books);
    } catch (err) {
      if (mine === latest.current) setError(err.message);
    }
  }, [api, month]);
  useEffect(() => { load(); }, [load]);
  const pickMonth = (event) => {
    const next = new URLSearchParams(params);
    next.set("month", event.target.value);
    setParams(next, { replace: true });
  };

  if (error) return <ActionFeedback error onRetry={load} className="min-h-20">{error}</ActionFeedback>;
  if (!costs) return <KeptRoom id="costs" waiting><ActionFeedback className="min-h-20">Loading costs...</ActionFeedback></KeptRoom>;
  const picker = (
    <div className="w-32 shrink-0">
      <Select aria-label="Month" value={costs.month} onChange={pickMonth}>
        {[...costs.months].reverse().map((m) => <option key={m} value={m}>{fmtMonth(m)}</option>)}
      </Select>
    </div>
  );
  return (
    <KeptRoom id="costs"><div className="space-y-5">
      <ChartCard {...costsHead(costs)} action={picker} animate>
        {costs.warning && <div className="mb-2 text-14 text-alert-fg">{costs.warning}</div>}
        <Lines key={costs.month} lines={costs.lines} onPick={setCharge} />
        <RowLink href="/admin/tax?tab=expenses" className={buttonStyles({ density: "comfortable", className: "mt-3 w-full no-underline md:w-auto" })}>Add cost</RowLink>
      </ChartCard>
      <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
        <ChartCard {...softwareHead(costs.software)} animate>
          <SmoothLine label="Software and AI" unfinished points={softwarePoints(costs.software)} />
        </ChartCard>
        {costs.leftOut.length > 0 && (
          <ChartCard {...leftOutHead(costs)} animate>
            <Lines key={costs.month} lines={costs.leftOut} onPick={setCharge} />
          </ChartCard>
        )}
      </div>
      {charge && <MoveCharge charge={charge} api={api} onClose={() => setCharge(null)} onMoved={() => { setCharge(null); load(); }} />}
    </div></KeptRoom>
  );
}
