import React from "react";
import DiagnoseSheet from "../protocols/DiagnoseSheet";
import IdentifySheet, { useIdentify } from "../protocols/IdentifySheet";
import PhotoDiagnosis from "../protocols/PhotoDiagnosis";
import { InfoSheet } from "../protocols/SheetRows";
import { ActionFeedback, Button, UiSurface } from "../ui";
import { LawnFor } from "./LawnMixSheet";
import { colorsFrom } from "./MixParts";
import { SeenFor } from "./SeenProducts";

/** The visit's own panel is at 1000. */
export const OVER_VISIT = 1100;

// A photo of what is in front of the technician, what it likely is, and what this visit has for it (owner 2026-12-26). The products
// and rates are always the visit's own program's, never the photo reader's.
export default function VisitDiagnose({ card, colors, onOther, onClose }) {
  const lawn = card.serviceLine === "lawn";
  const identify = useIdentify();
  const use = (names) => {
    const products = (lawn ? LawnFor : SeenFor)({ card, names });
    if (products) return <UiSurface key="use" density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)" }}>{products}</UiSurface>;
    return <React.Fragment key="use"><ActionFeedback>Nothing on this visit&apos;s list for it.</ActionFeedback><Button className="w-full" onClick={onOther}>Other products</Button></React.Fragment>;
  };
  if (identify === undefined) return <InfoSheet title="Diagnose" layer={OVER_VISIT} onClose={onClose}><ActionFeedback>Loading</ActionFeedback></InfoSheet>;
  // Roach, flea and bed bug visits are pest work.
  const line = ["lawn", "tree_shrub"].includes(card.serviceLine) ? card.serviceLine : "pest";
  if (identify?.diagnose) return <PhotoDiagnosis layer={OVER_VISIT} line={line} grass={card.lawnGrass?.grassType || null} use={use} onClose={onClose} />;
  return lawn ? <DiagnoseSheet layer={OVER_VISIT} use={use} onClose={onClose} /> : <IdentifySheet layer={OVER_VISIT} title="Diagnose" mode="pest" line={card.serviceLine} use={use} onClose={onClose} />;
}
