import React from "react";
import DiagnoseSheet from "../protocols/DiagnoseSheet";
import IdentifySheet from "../protocols/IdentifySheet";
import { ActionFeedback, Button, UiSurface } from "../ui";
import { LawnFor } from "./LawnMixSheet";
import { SeenFor } from "./SeenProducts";
import { colorsFrom } from "./TreeShrubMixSheet";

/** The visit's own panel is at 1000. */
export const OVER_VISIT = 1100;

// A photo of what is in front of the technician, what it likely is, and what this visit has for it (owner 2026-12-26). The products
// and rates are always the visit's own program's, never the photo reader's.
export default function VisitDiagnose({ card, colors, onOther, onClose }) {
  const lawn = card.serviceLine === "lawn";
  const use = (names) => {
    const products = (lawn ? LawnFor : SeenFor)({ card, names });
    if (products) return <UiSurface key="use" density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)" }}>{products}</UiSurface>;
    return <React.Fragment key="use"><ActionFeedback>Nothing on this visit&apos;s list for it.</ActionFeedback><Button className="w-full" onClick={onOther}>Other products</Button></React.Fragment>;
  };
  return lawn ? <DiagnoseSheet layer={OVER_VISIT} use={use} onClose={onClose} /> : <IdentifySheet layer={OVER_VISIT} title="Diagnose" mode="pest" line={card.serviceLine} use={use} onClose={onClose} />;
}
