import { useEffect, useState } from "react";
import { getStaffDeviceDataEpoch } from "../../lib/adminAuth";
import { SCHEDULE_FETCH_TIMEOUT_MS } from "../../lib/adminOfflineCore";
import { adminFetch } from "../../utils/admin-fetch";
import { Button, Dialog, DialogBody, DialogFooter } from "../ui";

// Only these visit forms need products. Each opening gets its own current
// catalog. Never mount a form with an empty substitute during a failed read.
export function withVisitProducts(Panel, field = "products") {
  return function VisitProducts(props) {
    const [epoch] = useState(getStaffDeviceDataEpoch);
    const [attempt, setAttempt] = useState(0);
    const [products, setProducts] = useState(null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
        setFailed(true);
      }, SCHEDULE_FETCH_TIMEOUT_MS);
      adminFetch("/admin/dispatch/products/catalog?fields=form", { signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          if (!Array.isArray(result?.products)) setFailed(true);
          else setProducts(result.products);
        })
        .catch(() => { if (!controller.signal.aborted) setFailed(true); })
        .finally(() => clearTimeout(timer));
      return () => { clearTimeout(timer); controller.abort(); };
    }, [attempt]);

    if (epoch !== getStaffDeviceDataEpoch()) return null;
    if (products) return <Panel {...props} {...{ [field]: products }} />;
    return (
      <Dialog open size="sm" aria-label="Visit products" onClose={props.onClose}>
        <DialogBody>
          {failed ? <p role="alert">Could not load visit products. Check your connection and try again.</p>
            : <p role="status">Loading visit products…</p>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={props.onClose}>Cancel</Button>
          {failed && <Button type="button" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>Retry</Button>}
        </DialogFooter>
      </Dialog>
    );
  };
}
