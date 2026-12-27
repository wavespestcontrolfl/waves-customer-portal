import React, { createContext, useContext } from "react";
import { useFeatureFlag } from "../hooks/useFeatureFlag";

// Product warnings on the visit screens (over a label rate, a yearly limit, rotation, a ban, off plan, wrong grass), on or off
// (owner 2026-12-26: "techs get nothing, only alerts are admin alerts for now"). One switch with the technician alerts,
// GATE_TECH_ALERTS; the office hears of a label or legal limit when the visit is completed (completion-label-audit.js).
// Every other page shows them. Amounts, mixing steps, missing answers and errors are not warnings and always show.
const Shown = createContext(true);

export const useProductWarnings = () => useContext(Shown);

/** A function over a list of product-warning lines: the list, or none of them while they are off. */
export function useWarned() {
  const shown = useProductWarnings();
  return (lines) => (shown ? lines : []);
}

/** `instead`: plain words for a warning that stands where an amount would. */
export function ProductWarning({ children, instead = null }) {
  return useProductWarnings() ? children : instead;
}

/** The visit screens. Off until the switch is read as on, and off when it cannot be read. */
export function VisitScreens({ children }) {
  return <Shown.Provider value={useFeatureFlag("tech_alerts")}>{children}</Shown.Provider>;
}

/** The same for one value, in a test or a page that already knows it. */
export const ProductWarningsProvider = Shown.Provider;
