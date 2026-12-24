// admin-ui-standard: v1
import { useRef, useState } from "react";

// State of the one customer search the enroll, convert and submit dialogs share.
// custReq numbers each lookup so a reply for an older query, or one landing after
// a pick, a clear or a close (resetCustSearch), is dropped.
export function useCustomerSearch() {
  const [custSearch, setCustSearch] = useState("");
  const [custResults, setCustResults] = useState([]);
  const custReq = useRef(0);
  const resetCustSearch = (text = "") => {
    custReq.current += 1;
    setCustSearch(text);
    setCustResults([]);
  };
  return { custSearch, setCustSearch, custResults, setCustResults, custReq, resetCustSearch };
}
