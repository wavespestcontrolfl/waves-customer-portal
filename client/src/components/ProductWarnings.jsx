import React, { createContext, useContext } from "react";
import { useFeatureFlag } from "../hooks/useFeatureFlag";
import { bahiaStop, isUnread, unreadOnly, withoutYearly } from "../lib/quiet-notes";
import PLAN_PROBLEMS from "../../../shared/lawn-plan-problem-codes.json";

// Product warnings on the visit screens (over a label rate, a yearly limit, rotation, a ban, off plan, wrong grass), on or off
// (owner 2026-12-28: "Product warnings would be only admin"). The server sends `tech_alerts` false for everyone, whatever GATE_TECH_ALERTS
// says; admins hear of a label or legal limit when the visit is completed (completion-label-audit.js).
// Every other page shows them. One shows on a visit too (owner 2026-12-30): Celsius and Blindside on a Bahia lawn (`useGrassLine`). Amounts, mixing steps, missing answers and errors are not warnings and always show.
const Shown = createContext(true);

export const useProductWarnings = () => useContext(Shown);

/** A function over a list of product-warning lines: the list, or while they are off only that a check did not run. */
export function useWarned() {
  const shown = useProductWarnings();
  return (lines) => (shown ? lines : lines.filter(Boolean).map(unreadOnly).filter(Boolean));
}

/** A lawn plan notice that is not a product warning: something missing, not read, out of stock, or how to mix it. */
export const isPlanProblem = ({ code, message }) => PLAN_PROBLEMS.includes(code) || /could not be read/i.test(message || "");

/** What to say beside a protocol rate (visitProductRates): with product warnings off, only its sprayer and a rate not on file. */
export function useRateWarning() {
  const shown = useProductWarnings();
  return (rate) => (shown ? rate.warning : rate.equipment);
}

/** A function over one line that is only partly a product warning: as it is, or `quiet` of it (lib/quiet-notes.js) while they are off. */
export function useQuiet(quiet) {
  const shown = useProductWarnings();
  return (text) => (shown || !text ? text : quiet(text));
}

/** A function over a product's grass note: as it is, or while warnings are off the Bahia line (`bahiaStop`), else `quiet` of the note. */
export function useGrassLine(quiet) {
  const said = useQuiet(quiet), shown = useProductWarnings();
  return (name, note, onBahia) => (!shown && bahiaStop(name, onBahia)) || said(note);
}

/** A picked rate's own note. With product warnings off, only its words on when that rate may be used. */
export const useStepNote = () => useQuiet(withoutYearly);

/** `instead`: plain words for a warning that stands where an amount would. `of`: the warning's text, which stays when it says a check did not run. */
export function ProductWarning({ children, instead = null, of = "" }) {
  return useProductWarnings() || isUnread(of) ? children : instead;
}

/** The visit screens. Off until the switch is read as on, and off when it cannot be read. */
export function VisitScreens({ children }) {
  return <Shown.Provider value={useFeatureFlag("tech_alerts")}>{children}</Shown.Provider>;
}

/** The same for one value, in a test or a page that already knows it. */
export const ProductWarningsProvider = Shown.Provider;
