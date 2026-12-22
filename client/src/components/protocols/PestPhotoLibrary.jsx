// admin-ui-standard: v1
// The office list of Pest ID photos on the Protocols tab. Technicians see one only after the owner approves it here.
import React, { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { MobileCreateAction } from "../admin/AdminMobileActionSlot";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, useConfirmDialog } from "../ui";
import PestPhotoForm from "./PestPhotoForm";

function Row({ photo, canDecide, busy, act }) {
  return <section aria-label={photo.name} className="flex gap-3 border-b border-zinc-200 pb-4 text-ui-body last:border-0 last:pb-0">
    <img src={photo.photoUrl} alt="" className="h-20 w-20 shrink-0 rounded-[10px] object-cover" />
    <div className="min-w-0 flex-1 space-y-1">
      <h3 className="m-0 text-16 font-medium text-zinc-900">{photo.name}</h3>
      <Badge tone={photo.approved ? "neutral" : "strong"}>{photo.approved ? "Shown to technicians" : "Waiting for approval"}</Badge>
      {photo.caption && <p className="m-0 text-ink-secondary">{photo.caption}</p>}
      {canDecide && <div className="flex flex-wrap gap-2">
        {!photo.approved && <Button disabled={busy} onClick={() => act("approve", photo)}>Approve</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => act("remove", photo)}>Remove</Button>
      </div>}
    </div>
  </section>;
}

export default function PestPhotoLibrary() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [confirm, confirmDialog] = useConfirmDialog();
  const load = useCallback(async () => {
    const res = await adminFetch("/admin/protocols/pest-photos").catch(() => null);
    if (!res?.ok) { setError("Could not load the Pest ID photos."); return; }
    setData(await res.json()); setError("");
  }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (action, photo) => {
    if (action === "remove" && !(await confirm(`Remove this ${photo.name} photo? It leaves every screen and is deleted.`, { confirmLabel: "Remove" }))) return;
    setBusy(true);
    const path = `/admin/protocols/pest-photos/${photo.id}`;
    const res = await (action === "remove" ? adminFetch(path, { method: "DELETE" }) : adminFetch(`${path}/approve`, { method: "POST" })).catch(() => null);
    setBusy(false);
    if (res?.ok) await load(); else setError(`Could not ${action} the photo. Try again.`);
  };
  return <Card className="mt-4">
    <CardHeader className="flex items-center justify-between gap-3"><CardTitle>Pest ID photos</CardTitle>{data?.canDecide && <MobileCreateAction onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setAdding(true); }}>+ Add a photo</MobileCreateAction>}</CardHeader>
    <CardBody className="space-y-4">
      {error && <ActionFeedback error action={<Button onClick={load}>Retry</Button>}>{error}</ActionFeedback>}
      {data && !data.photos.length && <p className="m-0 text-ui-body text-ink-secondary">No photos yet.</p>}
      {data?.photos.map((photo) => <Row key={photo.id} photo={photo} canDecide={data.canDecide} busy={busy} act={act} />)}
    </CardBody>
    {adding && <PestPhotoForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load(); }} />}
    {confirmDialog}
  </Card>;
}
