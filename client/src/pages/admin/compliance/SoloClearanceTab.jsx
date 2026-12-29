// admin-ui-standard: v1
// Compliance > Work alone: what each person has on file for each service, and the owner's decision. It shows and warns only.
// Scheduling, dispatch and closing a visit never read it.
import React from "react";
import { ActionFeedback, Badge, Button, Card, CardBody, Table, TBody, TD, TH, THead, TR, useConfirmDialog } from "../../../components/ui";
import { formatETDate } from "../../../lib/timezone";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { API, ErrorState, useKeptFetch, useRecordSender } from "./complianceShared";

const STATE_WORDS = { on_file: "On file", expired: "Expired", no_expiry: "No expiry entered", not_entered: "Not entered" };
const STATE_TONES = { on_file: "neutral", expired: "alert", no_expiry: "warn", not_entered: "warn" };

function FieldDays({ service }) {
  return <div className="space-y-1">
    {service.fieldDays.map((row) => <div key={row.category} className="u-nums">{row.category}: {row.days} of {row.needed} days</div>)}
    <div className="u-nums">{service.trainingHours.logged} of {service.trainingHours.needed} hours, all categories</div>
    {service.questions.map((question) => <div key={question} className="max-w-80 text-ink-secondary">{question}</div>)}
  </div>;
}

function Decision({ service }) {
  const [latest, ...earlier] = service.history;
  if (!latest) return <span className="text-ink-secondary">Not cleared</span>;
  const line = (row) => `${row.decision === "cleared" ? "Cleared" : "Undone"} ${formatETDate(row.decidedAt)}${row.decidedBy ? ` by ${row.decidedBy}` : ""}`;
  return <div className="max-w-80 space-y-1">
    <div className="font-medium text-zinc-900">{line(latest)}</div>
    <div className="text-ink-secondary">{latest.note}</div>
    {service.cleared && service.openItems.length > 0 && <Badge tone="warn">Still open: {service.openItems.join(", ")}</Badge>}
    {earlier.length > 0 && <details><summary className="min-h-11 cursor-pointer content-center text-ink-secondary">History</summary>
      {earlier.map((row) => <div key={row.id} className="mt-1 text-ink-secondary">{line(row)}: {row.note}</div>)}
    </details>}
  </div>;
}

function PersonTable({ person, canDecide, saving, onDecide }) {
  return <Card><CardBody className="space-y-3">
    <h2 className="m-0 text-16 font-medium text-zinc-900">{person.name}</h2>
    <Table layout="records">
      <THead><TR>{["Service", "Field days logged", "Certificates", "Cleared to work alone", ...(canDecide ? [""] : [])].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
      <TBody>{person.services.map((service) => <TR key={service.family}>
        <TD className="font-medium text-zinc-900">{service.label}</TD>
        <TD data-label="Field days logged"><FieldDays service={service} /></TD>
        <TD data-label="Certificates"><div className="space-y-1">{service.certificates.map((item) => <div key={item.label} className="flex flex-wrap items-center gap-x-2">
          <span>{item.label}</span><Badge tone={STATE_TONES[item.state]}>{STATE_WORDS[item.state]}</Badge>
        </div>)}</div></TD>
        <TD data-label="Cleared to work alone"><Decision service={service} /></TD>
        {canDecide && <TD className="whitespace-nowrap text-right"><Button variant={service.cleared ? "ghost" : "primary"} disabled={saving} aria-label={`${service.cleared ? "Undo" : "Clear"} ${person.name} for ${service.label}`} onClick={() => onDecide(person, service)}>{service.cleared ? "Undo" : "Clear"}</Button></TD>}
      </TR>)}</TBody>
    </Table>
  </CardBody></Card>;
}

export default function SoloClearanceTab({ token }) {
  const { data, fresh, error, reload } = useKeptFetch(`${API}/solo-clearances`, token);
  const { send, saving, saveError } = useRecordSender(token, reload);
  const [confirm, confirmDialog] = useConfirmDialog();
  const decide = async (person, service) => {
    const open = service.openItems.length ? `\n\nStill open: ${service.openItems.join(", ")}.` : "";
    const [question, labels] = service.cleared
      ? [`Undo the ${service.label.toLowerCase()} clearance for ${person.name}? The history stays.`, { input: "Why", confirmLabel: "Undo clearance" }]
      : [`Clear ${person.name} to work alone on ${service.label.toLowerCase()} visits?${open}`, { input: "What they showed you", confirmLabel: "Clear" }];
    const save = (note) => send(`${API}/licenses/${person.id}/solo-clearances`, {
      method: "POST", body: JSON.stringify({ service_family: service.family, decision: service.cleared ? "undone" : "cleared", note }),
    }, "Couldn't save it");
    // A failed save asks again with the note still typed in.
    let note = await confirm(question, labels);
    while (note && !(await save(note))) note = await confirm(`It was not saved. Try again.\n\n${question}`, { ...labels, value: note });
  };
  if (error) return <ErrorState onRetry={reload} className="min-h-20">Couldn't load the list: {error}</ErrorState>;
  if (!data) return <PhoneListLoading>Loading clearances…</PhoneListLoading>;
  return <div className="space-y-4">
    {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
    <HoldUntilFresh held={!fresh}><div className="space-y-4">{data.people.map((person) => <PersonTable key={person.id} person={person} canDecide={data.canDecide} saving={saving} onDecide={decide} />)}</div></HoldUntilFresh>
    {confirmDialog}
  </div>;
}
