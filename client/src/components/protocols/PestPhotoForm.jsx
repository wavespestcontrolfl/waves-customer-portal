// admin-ui-standard: v1
// Add one picture to a Pest ID entry (owner's login only). Used by the office list and by "Save as example" in Photo ID. Saving
// never shows it to technicians: that is a separate approval in the office list.
import React, { useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { ActionFeedback, Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, Select } from "../ui";

const PHOTO_TYPES = "image/jpeg,image/png,image/webp,image/heic,image/heif";

// The Pest ID entries, narrowed by what is typed. name: what Photo ID called it, matched on the server.
function SubjectPicker({ name, value, onChange }) {
  const [subjects, setSubjects] = useState([]);
  const [find, setFind] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    adminFetch(`/admin/protocols/pest-photos/subjects?name=${encodeURIComponent(name)}`)
      .then(async (res) => { if (!res.ok) throw new Error(); const body = await res.json(); setSubjects(body.subjects); if (body.suggested) onChange(body.suggested); })
      .catch(() => setFailed(true));
  }, [name, onChange]);
  const shown = subjects.filter((subject) => subject.value === value || subject.label.toLowerCase().includes(find.trim().toLowerCase()));
  return <>
    {failed && <ActionFeedback error>Could not load the Pest ID list. Close this and try again.</ActionFeedback>}
    <SearchInput density="touch" aria-label="Find in Pest ID" value={find} onChange={(event) => setFind(event.target.value)} />
    <Field label={`What the photo shows (${shown.length})`}><Select density="touch" required value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">Choose one</option>
      {shown.map((subject) => <option key={subject.value} value={subject.value}>{subject.label} · {subject.group}</option>)}
    </Select></Field>
  </>;
}

async function send(fields) {
  const body = new FormData();
  Object.entries(fields).forEach(([key, value]) => body.append(key, value));
  const res = await adminFetch("/admin/protocols/pest-photos", { method: "POST", body });
  const saved = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(saved.error || "Could not save the photo. Try again.");
}

export default function PestPhotoForm({ file = null, name = "", onClose, onSaved }) {
  const [subject, setSubject] = useState("");
  const [caption, setCaption] = useState("");
  const [photo, setPhoto] = useState(file);
  const [confirmed, setConfirmed] = useState(false);
  const [state, setState] = useState({});
  const submit = async (event) => {
    event.preventDefault();
    setState({ saving: true });
    try { await send({ subject, caption, privacy_confirmed: confirmed, photo }); onSaved(); } catch (err) { setState({ error: err.message }); }
  };
  return <Dialog open onClose={onClose} size="lg" aria-label="Add a Pest ID photo">
    <form onSubmit={submit} className="contents">
      <DialogHeader><DialogTitle>Add a Pest ID photo</DialogTitle></DialogHeader>
      <DialogBody className="space-y-3">
        {file ? <p className="m-0">This saves the photo you just took.</p>
          : <Field label="Photo"><Input type="file" density="touch" accept={PHOTO_TYPES} required onChange={(event) => { setPhoto(event.target.files[0] || null); setConfirmed(false); }} /></Field>}
        <SubjectPicker name={name} value={subject} onChange={setSubject} />
        <Field label="Caption (optional)"><Input density="touch" maxLength={200} value={caption} onChange={(event) => setCaption(event.target.value)} /></Field>
        <Checkbox checked={confirmed} disabled={!photo} onChange={(event) => setConfirmed(event.target.checked)} label="I looked at the photo: no face, plate, house number, name or gate code" />
        {state.error && <ActionFeedback error>{state.error}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" density="touch" onClick={onClose}>Cancel</Button>
        <Button type="submit" density="touch" disabled={state.saving || !confirmed || !subject}>{state.saving ? "Saving…" : "Save photo"}</Button>
      </DialogFooter>
    </form>
  </Dialog>;
}
