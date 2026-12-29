// admin-ui-standard: v1
import { useState } from "react";
import useCustomerSuggestions from "../../../hooks/useCustomerSuggestions";

// State of the one customer search the enroll, convert and submit dialogs share.
// resetCustSearch (a pick, a clear or a close) shows its text without searching for it.
export function useCustomerSearch() {
  const [{ text, typed }, setAsked] = useState({ text: "", typed: false });
  const custFound = useCustomerSuggestions(text, typed);
  return {
    custSearch: text,
    custFound,
    setCustSearch: (next) => setAsked({ text: next, typed: true }),
    resetCustSearch: (next = "") => setAsked({ text: next, typed: false }),
  };
}
