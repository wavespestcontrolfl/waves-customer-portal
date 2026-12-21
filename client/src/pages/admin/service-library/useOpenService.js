import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { confirmLeaveIfGuarded } from "../../../lib/navigation-guard";

export const NEW = "new";

// The open service lives in the URL (?service=<id>, or ?service=new; a discount in ?discount=), so
// the phone's own Back returns to the list and a link can open a service.
//
// The screen follows the URL, with one exception: a record with unsaved edits leaves only after
// the question. When the phone's Back is pressed the browser has already moved, and React Router
// shows the new URL before a listener can stop it (a browser runs the window's listeners in the
// order they were added). So the record stays on screen until the answer, and on Cancel the URL
// goes back to it. The page holds one of these, for its header and for its catalog.
export default function useOpenService(param = "service") {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const linked = params.get(param);
  const [openId, setOpenId] = useState(linked);
  // The open record's place in the browser's history.
  const place = useRef();
  // A new service takes the place of its form. The record makes that move itself, so nothing is asked.
  const own = useRef(false);
  const go = (id, options) => {
    const next = new URLSearchParams(params);
    if (id) next.set(param, id);
    else next.delete(param);
    setParams(next, options);
  };
  useEffect(() => {
    const at = window.history.state?.idx;
    if (linked === openId || own.current || confirmLeaveIfGuarded()) {
      own.current = false;
      place.current = at;
      setOpenId(linked);
      return;
    }
    // Cancel. The address goes back to the service: by the browser's own steps when it moved, else in
    // place. A place that is not known never becomes history.go(NaN), which reloads the page.
    const steps = place.current - at;
    if (Number.isInteger(steps) && steps !== 0) navigate(steps);
    else go(openId, { replace: true });
  }, [linked]);
  // The server can answer after its service was left. That answer must not close or replace what
  // is open now. The mark moves as the record is drawn, so a tap at once is no late answer.
  const openNow = useRef(openId);
  useLayoutEffect(() => {
    openNow.current = openId;
    return () => {
      openNow.current = null;
    };
  }, [openId]);
  const wasLeft = () => openNow.current !== openId;
  return {
    openId,
    open: (id) => go(id, { state: { fromList: true } }),
    // The new service takes the place of its empty form, so Back skips the form.
    replace: (id) => {
      if (wasLeft()) return;
      own.current = id !== linked;
      go(id, { replace: true, state: location.state });
    },
    // Unsaved edits are asked about above, whichever way the record is left.
    close: () => {
      if (wasLeft()) return;
      if (location.state?.fromList) navigate(-1);
      else go(null, { replace: true });
    },
  };
}
