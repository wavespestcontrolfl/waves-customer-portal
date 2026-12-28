// admin-ui-standard: v1
// Earlier price-match emails: the ones sent, dismissed or gone out of date. Newest first, five at a time.
// A line opens the email in a pop-up to read. Nothing here sends or changes a draft.
import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { ActionFeedback, Button, Card, CardBody, CardHeader, Dialog, DialogBody, DialogHeader, DialogTitle } from "../ui";
import PriceMatchDraft, { DraftRow } from "./PriceMatchDraft";

const PAGE = 5;

// `again` rises each time the waiting list above has been read again. The earlier emails read again with it: a draft
// can be written and sent from another tab, so what left the list on this screen is not enough to go by.
export default function PriceMatchHistory({ again }) {
  const [rows, setRows] = useState([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null); // { after }: the read to try again
  const [open, setOpen] = useState(null); // { id, draft, failed }: the email in the pop-up
  const reads = useRef({ last: 0, running: 0 });
  const opens = useRef(0);
  const shown = useRef(0);
  shown.current = rows.length;

  // `after` is the id of the last line, for the next five. Without it the list reads again from the top, as long as
  // it is now: the server gives 50 at most, so a longer list comes in more than one read. Only the newest read shows.
  // A `quiet` read is the one that follows the waiting list: it never starts while a read is on its way, so it drops
  // no page, and it leaves Load alone, so a tap on Load goes ahead of it.
  const read = useCallback(async (after, quiet) => {
    if (quiet && reads.current.running) return;
    const request = ++reads.current.last;
    reads.current.running += 1;
    if (!quiet) setBusy(true);
    try {
      const want = after ? PAGE : Math.max(PAGE, shown.current);
      let drafts = [];
      let data = { more: true };
      while (data.more && drafts.length < want) {
        const from = drafts.length ? drafts[drafts.length - 1].id : after;
        data = await adminFetch(`/admin/price-match/drafts?status=history&limit=${want - drafts.length}${from ? `&before=${from}` : ""}`);
        if (request !== reads.current.last) return;
        if (!data.drafts.length) break;
        drafts = [...drafts, ...data.drafts];
      }
      setRows((earlier) => (after ? [...earlier, ...drafts] : drafts));
      setMore(data.more);
      setFailed(null);
    } catch {
      if (request === reads.current.last) setFailed({ after });
    } finally {
      reads.current.running -= 1;
      if (request === reads.current.last) setBusy(false);
    }
  }, []);
  useEffect(() => { read(undefined, again > 0); }, [read, again]);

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
      <CardHeader><h2 className="text-ui-body font-medium">Earlier emails</h2></CardHeader>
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
        <DialogHeader onClose={close}><DialogTitle>Earlier email</DialogTitle></DialogHeader>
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
