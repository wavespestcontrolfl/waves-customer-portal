// admin-ui-standard: v1
import { useState } from "react";
import { MoneySectionCard } from "../../../components/admin/MoneyLayout";
import { ActionFeedback, Button, buttonStyles, CloseButton, Field, Input } from "../../../components/ui";
import { useConfirmDialog } from "../../../components/ui/ConfirmDialog";
import { useUiDensity } from "../../../components/ui/UiSurface";
import { formatETDateOnly } from "../../../lib/timezone";

// Taxes, Filings: the IRS deposits the owner schedules on EFTPS once a quarter (owner 2027-01-01, "Keep in the portal").
// The server says how much each month needs (payroll-deposit-plan.js). Saving records what was scheduled on EFTPS; the
// money is moved there, never here.

const EFTPS = "https://www.eftps.gov/eftps/";
const dollars = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const centsOf = (text) => {
  const plain = text.replace(/[$,\s]/g, "");
  return /^\d+(\.\d{1,2})?$/.test(plain) ? Math.round(Number(plain) * 100) : null;
};

function Scheduled({ label, payment, disabled, onRemove }) {
  return (
    <div className="money-row">
      <div className="money-row-main">
        <div className="money-row-label">{label}</div>
        <div className="money-subline u-nums">{`Scheduled for ${formatETDateOnly(payment.payOn)}`}</div>
      </div>
      <strong className="money-row-value u-nums">{dollars(payment.cents)}</strong>
      <CloseButton label={`Remove the ${label} payment`} disabled={disabled} onClick={onRemove} />
    </div>
  );
}

function ToSchedule({ month, typed, onType }) {
  return (
    <div className="money-row">
      <div className="money-row-main grid gap-2">
        <div className="flex flex-wrap justify-between gap-x-3">
          <span className="money-row-label">{month.label}</span>
          <span className="money-subline u-nums">{`Pay on ${formatETDateOnly(month.payOn)}`}</span>
        </div>
        {month.short && <p className="m-0 text-14 text-alert-fg">{`${dollars(month.toScheduleCents)} short`}</p>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount ($)">
            <Input inputMode="decimal" autoComplete="off" value={typed.amount} onChange={(e) => onType({ ...typed, amount: e.target.value })} />
          </Field>
          <Field label="EFTPS number">
            <Input inputMode="numeric" autoComplete="off" value={typed.number} onChange={(e) => onType({ ...typed, number: e.target.value })} />
          </Field>
        </div>
      </div>
    </div>
  );
}

export default function IrsDeposits({ months, call, disabled, onSaved }) {
  const [typed, setTyped] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, dialog] = useConfirmDialog();
  const density = useUiDensity();
  const open = months.filter((m) => m.toScheduleCents > 0);
  const entry = (m) => typed[m.month] || { amount: (m.toScheduleCents / 100).toFixed(2), number: "" };
  const ready = open.filter((m) => entry(m).number.trim());
  const locked = busy || disabled;

  async function change(path, options) {
    setBusy(true);
    setError("");
    try {
      await call(path, options);
      setTyped({});
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
      onSaved();
    }
  }
  function save(event) {
    event.preventDefault();
    const deposits = ready.map((m) => ({ month: m.month, cents: centsOf(entry(m).amount), confirmationNumber: entry(m).number.trim() }));
    if (deposits.some((d) => !d.cents)) return setError("Enter each amount in dollars, like 850.00.");
    return change("/admin/tax/deposits", { method: "POST", body: JSON.stringify({ deposits }) });
  }
  async function remove(label, payment) {
    const question = `Remove the ${dollars(payment.cents)} payment for ${label}? Cancel it on EFTPS too, or the money still leaves.`;
    if (await confirm(question, { confirmLabel: "Remove", cancelLabel: "Keep" })) await change(`/admin/tax/deposits/${payment.id}`, { method: "DELETE" });
  }

  if (!months.length) return null;
  return (
    <form onSubmit={save}>
      {dialog}
      <MoneySectionCard title={open.length ? "IRS deposits to schedule" : "IRS deposits"}>
        {months.flatMap((m) => [
          ...m.payments.map((p) => <Scheduled key={p.id} label={m.label} payment={p} disabled={locked} onRemove={() => remove(m.label, p)} />),
          m.toScheduleCents > 0 && <ToSchedule key={m.month} month={m} typed={entry(m)} onType={(next) => setTyped((now) => ({ ...now, [m.month]: next }))} />,
        ])}
        {error && <div className="money-card-section-pad"><ActionFeedback error>{error}</ActionFeedback></div>}
        {open.length > 0 && (
          <div className="money-card-section-pad grid grid-cols-2 gap-2">
            <a className={buttonStyles({ density, className: "no-underline" })} href={EFTPS} target="_blank" rel="noreferrer">EFTPS</a>
            <Button type="submit" disabled={locked || !ready.length}>Save</Button>
          </div>
        )}
      </MoneySectionCard>
    </form>
  );
}
