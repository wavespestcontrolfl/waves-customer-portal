import { useEffect, useRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { confirmLeaveIfGuarded } from "../../../lib/navigation-guard";

export const NEW = "new";

// The open service lives in the URL (?service=<id>, or ?service=new), so the phone's own Back
// returns to the list and a link can open a service.
export default function useOpenService() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const openId = params.get("service");
  // The server can answer after its service was left. That answer must not close or replace what
  // is open now.
  const openNow = useRef(null);
  useEffect(() => {
    openNow.current = openId;
    return () => {
      openNow.current = null;
    };
  }, [openId]);
  const wasLeft = () => openNow.current !== openId;
  const go = (id, options) => {
    const next = new URLSearchParams(params);
    if (id) next.set("service", id);
    else next.delete("service");
    setParams(next, options);
  };
  return {
    openId,
    open: (id) => go(id, { state: { fromList: true } }),
    // The new service takes the place of its empty form, so Back skips the form.
    replace: (id) => {
      if (!wasLeft()) go(id, { replace: true, state: location.state });
    },
    close: () => {
      if (wasLeft()) return;
      // Unsaved edits are asked about once: by the browser's Back, or here for a direct link.
      if (location.state?.fromList) navigate(-1);
      else if (confirmLeaveIfGuarded()) go(null, { replace: true });
    },
  };
}
