// admin-ui-standard: v1
// Earlier price-match emails: the ones sent, dismissed or gone out of date. Newest first, five at a time.
// A line opens the email in a pop-up to read. Nothing here sends or changes a draft.
import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { ActionFeedback, Button, Card, CardBody, CardHeader, Dialog, DialogBody, DialogHeader, DialogTitle } from "../ui";
import PriceMatchDraft, { DraftRow } from "./PriceMatchDraft";

const PAGE = 5;

// What is still not read when a read ends: the list from the top, a next page, or neither. A read settles only its own
// kind, so a page never hides a failed read from the top, and a read from the top hides a failed page only when it
// finds no older email left. A new answer each time: every read that ends draws the screen again.
const notRead = (was, page, ok, more) => {
  const left = { top: page ? Boolean(was?.top) : !ok, page: page ? !ok : Boolean(was?.page) && more };
  return left.top || left.page ? left : null;
};

// `again` rises each time the waiting list above has been read again, and the earlier emails then read again too: a
// draft can be written and sent from another tab, so what left the list on this screen is not enough to go by.
// One read at a time. A read that follows the waiting list waits for the one on its way, and a tap on Load or Retry
// waits for it in turn, so no page is dropped and a page always starts after the last line as it is then.
export default function PriceMatchHistory({ again }) {
  const [rows, setRows] = useState([]);
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState(null); // { top, page }: what a failed read left unread
  const [asked, setAsked] = useState(null); // "top" or "page": what a tap asked for and is not read yet
  const [open, setOpen] = useState(null); // { id, draft, failed }: the email in the pop-up
  const reads = useRef({ running: false, followed: -1 });
  const opens = useRef(0);
  reads.current.shown = rows.length;

  // `after` is the id of the last line, for the next five. Without it the list reads again from the top, as long as
  // it is now: the server gives 50 at most, so a longer list comes in more than one read.
  const read = useCallback(async (after, tapped) => {
    reads.current.running = true;
    try {
      const want = after ? PAGE : Math.max(PAGE, reads.current.shown);
      let drafts = [];
      let data = { more: true };
      while (data.more && drafts.length < want) {
        const from = drafts.length ? drafts[drafts.length - 1].id : after;
        data = await adminFetch(`/admin/price-match/drafts?status=history&limit=${want - drafts.length}${from ? `&before=${from}` : ""}`);
        if (!data.drafts.length) break;
        drafts = [...drafts, ...data.drafts];
      }
      setRows((earlier) => (after ? [...earlier, ...drafts] : drafts));
      setMore(data.more);
      setFailed((was) => notRead(was, Boolean(after), true, data.more));
    } catch {
      setFailed((was) => notRead(was, Boolean(after), false, true));
    } finally {
      reads.current.running = false;
      if (tapped) setAsked(null);
    }
  }, []);
  // After every draw: a tap first, then the read that follows the waiting list. The first of those is the screen's own.
  useEffect(() => {
    if (reads.current.running) return;
    if (asked) read(asked === "page" ? rows[rows.length - 1]?.id : undefined, true);
    else if (reads.current.followed !== again) { reads.current.followed = again; read(); }
  });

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
  const close = useCallback(() => { opens.current += 1; setOpen(null); }, []); // a read still on its way opens nothing

  if (!rows.length && !failed) return null;
  return (
    <Card className="mt-4 min-w-0 overflow-hidden">
      <CardHeader><h2 className="text-ui-body font-medium">Earlier emails</h2></CardHeader>
      {rows.map((draft) => <DraftRow key={draft.id} draft={draft} onClick={() => view(draft.id)} />)}
      {failed && (
        <CardBody>
          <ActionFeedback error onRetry={() => setAsked(failed.top ? "top" : "page")}>Earlier emails did not load.</ActionFeedback>
        </CardBody>
      )}
      {more && !failed && (
        <div className="p-3">
          <Button className="w-full" disabled={Boolean(asked)} onClick={() => setAsked("page")}>Load</Button>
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
