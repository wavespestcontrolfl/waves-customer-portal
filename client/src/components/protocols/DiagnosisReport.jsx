// admin-ui-standard: v1
// A diagnosis for someone who is not a customer yet: a link to the report, or a lead for the office. Nothing is sent from here, the
// link is copied. The server writes the report again from the findings and photos the technician just read.
import React, { useRef, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { ActionFeedback, Button, Field, Input } from "../ui";
import SheetRows, { CopyText, OpenRow, RowCard } from "./SheetRows";

export async function postDiagnosis(path, body) {
  const res = await adminFetch(`/tech/lawn-diagnostic${path}`, { method: "POST", body }).catch(() => { throw new Error("Check your connection and try again."); });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(answer.error || "That did not work. Try again.");
  return answer;
}

const FIELDS = [["name", "Name"], ["email", "Email", { type: "email" }], ["phone", "Phone", { type: "tel" }], ["line1", "Address"], ["city", "City"], ["zip", "ZIP", { inputMode: "numeric", maxLength: 10 }]];
const HALF = ["city", "zip"];
const NOBODY = Object.fromEntries(FIELDS.map(([key]) => [key, ""]));

const filled = (who, keys) => {
  const pairs = keys.map((key) => [key, who[key].trim()]).filter(([, value]) => value);
  return pairs.length ? Object.fromEntries(pairs) : null;
};

// What is still missing for each. The server asks for the same.
const missing = {
  "/send": ({ contact, address }) => !(contact?.name && (contact.email || address?.line1)) && "Enter a name, and an email or an address.",
  "/lead": ({ contact }) => !contact && "Enter a name, an email or a phone.",
};

function draftOf({ answer: { reportContract, diagnosisRunId }, photos }) {
  const { photo_quality: quality, photo_limitations: limitations } = reportContract.input_assessment || {};
  return {
    mode: "prospect", findings: reportContract.diagnosis?.findings || [], appliedProducts: [], compliance: {}, diagnosisRunId,
    // How well the photos could be read: without it the server takes them for unreadable and leaves the diagnosis out.
    photos: photos.map(({ id }) => ({ photo_id: id, quality: quality || "limited", limitations: limitations || [] })),
  };
}

export default function DiagnosisReport({ answer, photos }) {
  const [open, setOpen] = useState(false);
  const [who, setWho] = useState(NOBODY);
  const [{ busy, error, url, lead }, setState] = useState({});
  const saved = useRef(null); // the diagnosis is saved once, whatever is tried again
  const set = (next) => setState((had) => ({ ...had, ...next }));
  // A link is for the person it was made for.
  const type = (key) => (event) => { setWho({ ...who, [key]: event.target.value }); set({ url: "", error: "" }); };

  async function make(path, done) {
    const to = { contact: filled(who, ["name", "email", "phone"]), address: filled(who, ["line1", "city", "zip"]) };
    const gap = missing[path](to);
    if (gap) { set({ error: gap }); return; }
    set({ busy: path, error: "" });
    try {
      saved.current ||= (await postDiagnosis("", { ...draftOf({ answer, photos }), ...to })).id;
      const made = await postDiagnosis(`/${saved.current}${path}`, to);
      set({ busy: "", ...done(made) });
    } catch (err) {
      set({ busy: "", error: err.message });
    }
  }

  return <>
    <RowCard>
      <OpenRow name="Prospect" expanded={open} onOpen={() => setOpen(!open)}>
        <div className="grid grid-cols-2 gap-3 px-4 pb-4">
          {FIELDS.map(([key, label, props]) => (
            <Field key={key} label={label} className={HALF.includes(key) ? "" : "col-span-2"}>
              <Input autoComplete="off" disabled={Boolean(busy)} value={who[key]} onChange={type(key)} {...props} />
            </Field>
          ))}
          <Button loading={busy === "/send"} disabled={Boolean(busy)} onClick={() => make("/send", (made) => ({ url: window.location.origin + made.url }))}>Get link</Button>
          <Button loading={busy === "/lead"} disabled={Boolean(busy || lead)} onClick={() => make("/lead", () => ({ lead: true }))}>{lead ? "Lead saved" : "Save lead"}</Button>
        </div>
      </OpenRow>
    </RowCard>
    {error && <ActionFeedback error>{error}</ActionFeedback>}
    <div aria-live="polite" className="empty:hidden">{url && <SheetRows title="Report" lines={[<CopyText key={url} text={url} />]} />}</div>
  </>;
}
