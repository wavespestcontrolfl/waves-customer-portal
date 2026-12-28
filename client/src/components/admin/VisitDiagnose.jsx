import React from "react";
import DiagnoseSheet from "../protocols/DiagnoseSheet";
import IdentifySheet, { useIdentify } from "../protocols/IdentifySheet";
import PhotoDiagnosis from "../protocols/PhotoDiagnosis";
import { InfoSheet } from "../protocols/SheetRows";
import { ActionFeedback, Button } from "../ui";

/** The visit's own panel is at 1000. */
export const OVER_VISIT = 1100;

// A photo of what is in front of the technician, what it could be, and what the owner approved to do about it on this stop. No product
// is picked from a name: matching words offered wrong ones (owner 2026-12-27).
export default function VisitDiagnose({ card, isAdmin, onOther, onClose }) {
  const lawn = card.serviceLine === "lawn";
  const identify = useIdentify();
  const use = () => <Button key="use" variant="row" className="min-h-11 w-full" onClick={onOther}>Other products</Button>;
  if (identify === undefined) return <InfoSheet title="Diagnose" layer={OVER_VISIT} onClose={onClose}><ActionFeedback>Loading</ActionFeedback></InfoSheet>;
  // Roach, flea and bed bug visits are pest work.
  const line = { lawn: "lawn", tree_shrub: "tree_shrub", palm: "tree_shrub" }[card.serviceLine] || "pest";
  if (identify?.diagnose) return <PhotoDiagnosis layer={OVER_VISIT} line={line} grass={card.lawnGrass?.grassType || null} visitId={card.serviceId} isAdmin={isAdmin} other={use()} onClose={onClose} />;
  return lawn ? <DiagnoseSheet layer={OVER_VISIT} use={use} onClose={onClose} /> : <IdentifySheet layer={OVER_VISIT} title="Diagnose" mode="pest" line={card.serviceLine} use={use} onClose={onClose} />;
}
