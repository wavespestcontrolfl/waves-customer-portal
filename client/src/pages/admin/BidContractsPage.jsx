// admin-ui-standard: v1
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import ActionSlider from "../../components/admin/ActionSlider";
import { MobileCreateAction } from "../../components/admin/AdminMobileActionSlot";
import KeptRows from "../../components/admin/KeptRows";
import { GmailMark } from "../../components/admin/brandMarks";
import {
  ActionFeedback, Badge, Button, Card, CardBody, CloseButton, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, FormGrid, FormWide, Input, SwitchRow, Textarea, UiSurface,
} from "../../components/ui";
import useKeptRead from "../../hooks/useKeptRead";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDate } from "../../lib/timezone";
import { STEP, STEP_TITLE, contractDay, firstDraft } from "./bidContractWords";

// Bids > Contracts: the contracts other companies hold, soonest to end first, each with its one next step. The step and the
// days left come from the server (server/services/bid-desk/contracts.js). An email goes out only from Send.
const FAILED = "That did not work. Try again.";
async function contractsApi(path = "", options = {}) {
  const res = await adminFetch(`/admin/bid-contracts${path}`, options);
  const body = await res.json().catch(() => ({}));
  if (body.contracts) return body;
  throw Object.assign(new Error(body.error || FAILED), { status: res.status });
}
const readContracts = () => contractsApi();

const sentText = (contract) => `${contract.asked_unsure ? "May have sent" : "Sent"} ${formatETDate(contract.asked_at, { month: "short", day: "numeric" })}`;
const wasAsked = (contract) => contract.step && contract.asked_step === contract.step;
const isSent = (contract) => wasAsked(contract) && !contract.asked_unsure;

function ContractRow({ contract, onOpen, onWrite }) {
  const { step } = contract;
  return (
    <li className="ui-card flex items-center justify-between gap-3 rounded-md border-hairline border-zinc-200 bg-white px-4 py-3">
      <button type="button" onClick={onOpen} aria-label={`Open ${contract.name}`} className="u-focus-ring grid min-h-11 min-w-0 flex-1 gap-0.5 border-0 bg-transparent p-0 text-left text-ui-body text-zinc-900">
        <span className="break-words font-semibold">{contract.name}</span>
        <span className="break-words text-ink-secondary">{contract.buyer}</span>
        <span>{contract.days_left < 0 ? "Ended" : "Ends"} {contractDay(contract.ends_on)}</span>
        {step && !contract.is_hoa && contract.renewals_left === 0 && <span><Badge tone="accent">No renewals left</Badge></span>}
      </button>
      {isSent(contract) && <span className="shrink-0 whitespace-nowrap text-ui-body text-ink-secondary">{sentText(contract)}</span>}
      {step && !isSent(contract) && <Button className="min-w-[88px] shrink-0" aria-label={`${STEP_TITLE[step]}: ${contract.name}`} onClick={onWrite}>{STEP[step]}</Button>}
    </li>
  );
}

function Group({ title, rows, onOpen, onWrite }) {
  if (!rows.length) return null;
  return (
    <section className="mb-5">
      <h2 className="mb-2 text-ui-heading font-medium text-zinc-900">{title}</h2>
      <ul className="m-0 grid list-none gap-2 p-0">
        {rows.map((contract) => <ContractRow key={contract.id} contract={contract} onOpen={() => onOpen(contract)} onWrite={() => onWrite(contract)} />)}
      </ul>
    </section>
  );
}

function endsText({ ends_on: endsOn, days_left: days }) {
  if (days < 0) return contractDay(endsOn);
  if (days === 0) return `${contractDay(endsOn)}, today`;
  return `${contractDay(endsOn)}, ${days} day${days === 1 ? "" : "s"}`;
}

function factsOf(contract) {
  return [
    [contract.days_left < 0 ? "Ended" : "Ends", endsText(contract)],
    !contract.is_hoa && ["Renewals left", contract.renewals_left],
    contract.holder && ["Held by", contract.holder],
    contract.yearly_price != null && ["Price", `$${contract.yearly_price.toLocaleString("en-US")} a year`],
    contract.email && ["Email", <span key="email" className="inline-flex min-w-0 max-w-full items-center gap-2"><GmailMark size={16} /><span className="min-w-0 break-all">{contract.email}</span></span>],
    wasAsked(contract) && [STEP_TITLE[contract.step], sentText(contract)],
  ].filter(Boolean);
}

function ContractRecord({ contract, onClose, onBox }) {
  const { step } = contract;
  return (
    <Card><CardBody>
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0 text-ui-body text-ink-secondary">
          <h2 className="m-0 break-words text-18 font-medium leading-[1.35] text-zinc-900">{contract.name}</h2>
          <div className="break-words">{contract.buyer}</div>
        </div>
        <CloseButton className="shrink-0" onClick={onClose} />
      </div>
      <dl className="m-0 mb-4 grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-3">
        {factsOf(contract).map(([label, value]) => (
          <div key={label} className={`min-w-0 text-ui-body ${label === "Email" ? "col-span-2 md:col-span-1" : ""}`}>
            <dt className="text-ink-secondary">{label}</dt>
            <dd className="m-0 break-words font-medium text-zinc-900">{value}</dd>
          </div>
        ))}
      </dl>
      <ActionSlider label="Contract actions" actions={[
        step && !isSent(contract) && { key: "step", label: STEP[step], "aria-label": STEP_TITLE[step], onClick: () => onBox("write") },
        (contract.is_hoa || contract.renewals_left > 0) && { key: "renewed", label: "Renewed", onClick: () => onBox("renewed") },
        { key: "edit", label: "Edit", onClick: () => onBox("edit") },
      ]} />
    </CardBody></Card>
  );
}

// A box that saves: it stays open, with what was typed, until the server has it.
function SaveDialog({ title, size, action, ready, save, onClose, children }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => { if (!busy) onClose(); };
  const run = async () => {
    setBusy(true);
    setError("");
    try {
      await save();
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={close} size={size}>
      <DialogHeader onClose={close}><DialogTitle>{title}</DialogTitle></DialogHeader>
      <DialogBody>
        <fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">{children}</fieldset>
        {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
      </DialogBody>
      <DialogFooter><Button disabled={busy || !ready} onClick={run}>{action}</Button></DialogFooter>
    </Dialog>
  );
}

function WriteDialog({ contract, submit, onClose }) {
  const [draft, setDraft] = useState(() => firstDraft(contract));
  const set = (key) => (event) => setDraft((now) => ({ ...now, [key]: event.target.value }));
  const save = () => submit(`/${contract.id}/send`, "POST", { ...draft, step: contract.step, ends_on: contract.ends_on, asked_at: contract.asked_at });
  return (
    <SaveDialog title={STEP_TITLE[contract.step]} size="lg" action="Send" ready={Object.values(draft).every((value) => value.trim())} save={save} onClose={onClose}>
      <div className="grid gap-4">
        {wasAsked(contract) && <p className="m-0 text-ui-body text-warn-fg">This may have gone out already. Check the Sent folder first.</p>}
        <Field label="To"><Input type="email" value={draft.to} onChange={set("to")} /></Field>
        <Field label="Subject"><Input maxLength={300} value={draft.subject} onChange={set("subject")} /></Field>
        <Field label="Message"><Textarea rows={13} maxLength={10000} value={draft.message} onChange={set("message")} /></Field>
      </div>
    </SaveDialog>
  );
}

// Feb 29 has no day a year later, so it becomes Feb 28.
const nextYear = (day) => `${Number(day.slice(0, 4)) + 1}${day.slice(4).replace("-02-29", "-02-28")}`;

function RenewedDialog({ contract, submit, onClose }) {
  const [endsOn, setEndsOn] = useState(nextYear(contract.ends_on));
  const save = () => submit(`/${contract.id}/renew`, "POST", { from: contract.ends_on, ends_on: endsOn });
  return (
    <SaveDialog title="Renewed" size="sm" action="Save" ready={endsOn > contract.ends_on} save={save} onClose={onClose}>
      <Field label="New end date"><Input type="date" value={endsOn} onChange={(event) => setEndsOn(event.target.value)} /></Field>
    </SaveDialog>
  );
}

const text = (value) => (value == null ? "" : String(value));
const formOf = (contract) => ({
  name: text(contract?.name), buyer: text(contract?.buyer), holder: text(contract?.holder), yearly_price: text(contract?.yearly_price),
  ends_on: text(contract?.ends_on), renewals_left: text(contract?.renewals_left ?? 0), email: text(contract?.email), is_hoa: contract?.is_hoa === true,
});
const bodyOf = (form) => ({
  ...form,
  yearly_price: form.yearly_price.replace(/[$,\s]/g, "") || null,
  renewals_left: form.is_hoa ? 0 : form.renewals_left || 0,
});

function EditDialog({ contract, submit, onClose }) {
  const [form, setForm] = useState(() => formOf(contract));
  const set = (key) => (event) => setForm((now) => ({ ...now, [key]: event.target.value }));
  const save = () => (contract ? submit(`/${contract.id}`, "PUT", bodyOf(form)) : submit("", "POST", bodyOf(form)));
  const ready = Boolean(form.name.trim() && form.buyer.trim() && form.ends_on);
  return (
    <SaveDialog title={contract ? "Edit contract" : "New contract"} size="lg" action="Save" ready={ready} save={save} onClose={onClose}>
      <FormGrid>
        <FormWide><Field label="Work"><Input maxLength={200} value={form.name} onChange={set("name")} /></Field></FormWide>
        <FormWide><Field label="Agency or community"><Input maxLength={200} value={form.buyer} onChange={set("buyer")} /></Field></FormWide>
        <Field label="End date"><Input type="date" value={form.ends_on} onChange={set("ends_on")} /></Field>
        {!form.is_hoa && <Field label="Renewals left"><Input type="number" min="0" inputMode="numeric" value={form.renewals_left} onChange={set("renewals_left")} /></Field>}
        <Field label="Held by"><Input maxLength={200} value={form.holder} onChange={set("holder")} /></Field>
        <Field label="Dollars a year"><Input inputMode="decimal" value={form.yearly_price} onChange={set("yearly_price")} /></Field>
        <FormWide><Field label="Email"><Input type="email" value={form.email} onChange={set("email")} /></Field></FormWide>
      </FormGrid>
      <div className="mt-4"><SwitchRow label="HOA or condo" checked={form.is_hoa} onChange={() => setForm((now) => ({ ...now, is_hoa: !now.is_hoa }))} /></div>
    </SaveDialog>
  );
}

const BOXES = { write: WriteDialog, renewed: RenewedDialog, edit: EditDialog };

export default function BidContractsPage() {
  const read = useKeptRead("bid-contracts", readContracts, { anyWidth: true });
  const [params, setParams] = useSearchParams();
  const [box, setBox] = useState(null); // { kind, contract }
  const contracts = read.value?.contracts || [];
  const current = contracts.find((contract) => contract.id === params.get("contract"));
  // The open contract is in the URL, so its alert opens the contract itself.
  const open = (id) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (id) next.set("contract", id); else next.delete("contract");
    return next;
  }, { replace: true });
  const submit = async (path, method, body) => {
    try {
      const next = await contractsApi(path, { method, body });
      read.change(() => next);
    } catch (err) {
      void read.reread(); // it may have changed something, such as an email Gmail did not confirm
      throw err;
    }
  };
  const inSteps = (steps) => contracts.filter((contract) => steps.includes(contract.step));
  const on = { onOpen: (contract) => open(contract.id), onWrite: (contract) => setBox({ kind: "write", contract }) };
  const Box = box && BOXES[box.kind];
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      {!current && <div className="mb-4 flex justify-end empty:hidden"><MobileCreateAction aria-label="New contract" disabled={!read.fresh} onClick={() => setBox({ kind: "edit" })}>+ Contract</MobileCreateAction></div>}
      <KeptRows read={read} what="contracts" failed={(why, retry) => <ActionFeedback error onRetry={retry} className="mb-3">{why}</ActionFeedback>}>
        {current ? <ContractRecord contract={current} onClose={() => open(null)} onBox={(kind) => setBox({ kind, contract: current })} /> : (
          <>
            <Group title="Within 3 months" rows={inSteps(["ask", "write"])} {...on} />
            <Group title="Within 6 months" rows={inSteps(["pricing"])} {...on} />
            <Group title="Later" rows={inSteps([null])} {...on} />
          </>
        )}
      </KeptRows>
      {Box && <Box contract={box.contract} submit={submit} onClose={() => setBox(null)} />}
    </UiSurface>
  );
}
