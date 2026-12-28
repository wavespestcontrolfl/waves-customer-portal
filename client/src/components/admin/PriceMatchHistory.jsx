// admin-ui-standard: v1
// Earlier price-match emails: the ones sent, dismissed or gone out of date. Newest first, five at a time.
// A line opens the email in a pop-up to read. Nothing here sends or changes a draft.
import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { ActionFeedback, Button, Card, CardBody, CardHeader, Dialog, DialogBody, DialogHeader, DialogTitle } from "../ui";
import PriceMatchDraft, { DraftRow } from "./PriceMatchDraft";

const PAGE = 5;

// `moved` rises each time a draft leaves the waiting list. It is an earlier email from then on, so the list reads again.
export default function PriceMatchHistory({ moved }) {
  const [rows, setRows] = useState([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null); // { after }: the read to try again
  const [open, setOpen] = useState(null); // { id, draft, failed }: the email in the pop-up
  const reads = useRef(0);
  const opens = useRef(0);
  const shown = useRef(0);
  shown.current = rows.length;

  // `after` is the id of the last line, for the next five. Without it the list reads again from the top, as long as
  // it is now. Only the newest read shows: a slow page never lands on a fresher list.
  const read = useCallback(async (after) => {
    const request = ++reads.current;
    setBusy(true);
    try {
      const page = after ? `limit=${PAGE}&before=${after}` : `limit=${Math.max(PAGE, shown.current)}`;
      const data = await adminFetch(`/admin/price-match/drafts?status=history&${page}`);
      if (request !== reads.current) return;
      setRows((earlier) => (after ? [...earlier, ...data.drafts] : data.drafts));
      setMore(data.more);
      setFailed(null);
    } catch {
      if (request === reads.current) setFailed({ after });
    } finally {
      if (request === reads.current) setBusy(false);
    }
  }, []);
  useEffect(() => { read(); }, [read, moved]);

  const view = useCallback(async (id) => {
    const request = ++opens.current;
    setOpen({ id });
    try {
      const data = await adminFetch(`/admin/price-match/drafts/${id}`);
      if (request === opens.current) setOpen({ id, draft: data.draft });
    } catch {
      if (request === opens.current) setOpen({ id, failed: true });
    }
  }, []);
  const close = useCallback(() => {
    opens.current += 1; // a read still on its way opens nothing
    setOpen(null);
  }, []);

  if (!rows.length && !failed) return null;
  return (
    <Card className="mt-4 min-w-0 overflow-hidden">
      <CardHeader>
        <h2 className="text-ui-body font-medium">Earlier emails</h2>
      </CardHeader>
      {rows.map((draft) => <DraftRow key={draft.id} draft={draft} onClick={() => view(draft.id)} />)}
      {failed && (
        <CardBody>
          <ActionFeedback error onRetry={() => read(failed.after)}>Earlier emails did not load.</ActionFeedback>
        </CardBody>
      )}
      {more && !failed && (
        <div className="p-3">
          <Button className="w-full" disabled={busy} onClick={() => read(rows[rows.length - 1].id)}>Load</Button>
        </div>
      )}
      <Dialog open={Boolean(open)} onClose={close} size="lg">
        <DialogHeader onClose={close}>
          <DialogTitle>Earlier email</DialogTitle>
        </DialogHeader>
        {/* The pop-up is drawn outside the Inventory screen, so it asks for that screen's plain tags itself. */}
        <DialogBody className="ui-tags-plain">
          {open?.draft && <PriceMatchDraft draft={open.draft} />}
          {open?.failed && <ActionFeedback error onRetry={() => view(open.id)}>Couldn't load this email.</ActionFeedback>}
          {open && !open.draft && !open.failed && <p role="status" className="text-ui-body text-ink-secondary">Loading…</p>}
        </DialogBody>
      </Dialog>
    </Card>
  );
}
