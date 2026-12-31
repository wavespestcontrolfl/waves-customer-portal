// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle, useConfirmDialog } from "../../../../components/ui";
import { HoldUntilFresh, PhoneListLoading } from "../../../../hooks/usePhoneListReturn";
import { useUnsavedLeaveGuard } from "../../../../hooks/useUnsavedLeaveGuard";
import { adminFetch } from "../../../../utils/admin-fetch";
import { LEAVE_UNSAVED } from "../config";
import FactCard from "./FactCard";
import { FACT_STATES } from "./factCopy";
import FactForm from "./FactForm";
import HowItWillRead from "./HowItWillRead";
import useFactList from "./useFactList";

function AddDraft({ onSaved, onCancel, onTyped }) {
  return (
    <Card className="mb-4">
      <CardHeader><CardTitle className="text-18">Add a draft</CardTitle></CardHeader>
      <CardBody>
        <FactForm
          mode="new"
          onTyped={onTyped}
          onCancel={onCancel}
          onSubmit={async (values) => {
            const body = { topic: values.topic, factText: values.factText };
            if (values.question) body.question = values.question;
            if (values.ownerWords) body.ownerWords = values.ownerWords;
            await adminFetch("/admin/company-facts", { method: "POST", body: JSON.stringify(body) });
            onSaved();
          }}
        />
      </CardBody>
    </Card>
  );
}

function FactList({ list, status, onDone, onStale, onEditing, focusId }) {
  if (list.error && !list.facts.length) return <ActionFeedback error onRetry={list.reload}>{list.error}</ActionFeedback>;
  if (!list.facts.length) {
    return list.loading
      ? <PhoneListLoading>Loading facts…</PhoneListLoading>
      : <p className="text-ui-body text-ink-secondary">{status.empty}</p>;
  }
  return (
    <div className="grid grid-cols-1 gap-3">
      {list.facts.map((fact) => (
        <FactCard key={fact.id} fact={fact} ownerActions={list.ownerActions} onDone={onDone} onStale={onStale} onEditing={onEditing} highlight={fact.id === focusId} />
      ))}
      {list.error && <ActionFeedback error>{list.error}</ActionFeedback>}
      {list.nextCursor && <Button loading={list.loadingMore} disabled={list.refreshing} onClick={list.loadMore}>Load</Button>}
    </div>
  );
}

// The forms someone has typed in: a card's id, or "new" for Add a draft. Leaving the page asks through the leave guard.
// A move inside the page asks through askThen, which is told whether that move would drop any of the typing.
function useTypedForms() {
  const [typed, setTyped] = useState(() => new Set());
  const [confirm, confirmDialog] = useConfirmDialog();
  useUnsavedLeaveGuard(typed.size > 0);
  const markTyped = useCallback((id, on) => setTyped((prev) => {
    if (prev.has(id) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  }), []);
  const askThen = async (loses, move) => {
    if (!loses || (await confirm(...LEAVE_UNSAVED))) move();
  };
  return { typed, markTyped, askThen, confirmDialog };
}

// The page header shows this tab's state row and its "Add draft" action: the page holds the state on screen
// (`status`, `onStatus`) and reaches the two moves through `headerRef`. Before the page shows another section it
// asks through `leaveGuardRef`.
export default function CompanyFactsTab({ showFeedback, status: statusKey, onStatus, headerRef, leaveGuardRef }) {
  const [adding, setAdding] = useState(false);
  // The draft a change just made (outlined and scrolled to), and the notice offered when an open editor stopped the switch to Drafts.
  const [focusId, setFocusId] = useState(null);
  const [notice, setNotice] = useState(null);
  const editing = useRef(new Set());
  const { typed, markTyped, askThen, confirmDialog } = useTypedForms();
  // Another state replaces the cards, so it drops what was typed into one. Add a draft stays open across states.
  const cardTyped = [...typed].some((id) => id !== "new");
  const list = useFactList(statusKey, (id) => editing.current.has(id));
  const status = FACT_STATES.find((item) => item.key === statusKey);

  // An action reports back later, from the render it started in. These refs hold what is true NOW: the status on screen,
  // that status's reload, and the cards with an edit form open.
  const nowRef = useRef({});
  nowRef.current = { statusKey, reload: list.reload };
  const onEditing = useCallback((id, open, wrote = false) => {
    if (open) editing.current.add(id); else editing.current.delete(id);
    markTyped(id, open && wrote);
  }, [markTyped]);

  // A finished action: say so, then refresh the list on screen. It switches to the status the fact moved to only when the admin is still
  // looking at the status the action started in and has no edit form open; otherwise it never moves the admin. A new draft it made
  // (focusId) is then outlined, or offered through a "Show it" notice when an open editor stopped the switch.
  const done = (message, switchTo, origin, newId) => {
    if (message) showFeedback(message);
    const here = nowRef.current.statusKey;
    const sameView = !origin || origin === here;
    const moves = switchTo && switchTo !== here && sameView && editing.current.size === 0;
    if (moves) {
      onStatus(switchTo);
      setFocusId(newId || null);
    } else {
      nowRef.current.reload(true);
      if (newId && switchTo && sameView) setNotice({ id: newId, status: switchTo });
    }
  };
  const showNew = () => askThen(cardTyped, () => {
    onStatus(notice.status);
    setFocusId(notice.id);
    setNotice(null);
  });
  const chooseStatus = (key) => askThen(cardTyped && key !== statusKey, () => {
    onStatus(key);
    setFocusId(null);
    setNotice(null);
  });
  useEffect(() => {
    headerRef.current = { add: () => { setAdding(true); chooseStatus("draft"); }, choose: chooseStatus };
    leaveGuardRef.current = (move) => askThen(typed.size > 0, move);
    return () => { headerRef.current = null; leaveGuardRef.current = null; };
  });

  return (
    <div className="max-w-[900px]">
      {confirmDialog}
      {adding && (
        <AddDraft
          onTyped={() => markTyped("new", true)}
          onCancel={() => { setAdding(false); markTyped("new", false); }}
          onSaved={() => { setAdding(false); markTyped("new", false); showFeedback("Draft saved."); list.reload(true); }}
        />
      )}

      {statusKey === "approved" && !list.error && <HowItWillRead facts={list.loading ? null : list.facts} />}
      {notice && (
        <ActionFeedback className="mb-3">
          <span>The new draft is in Drafts. </span>
          <Button variant="ghost" onClick={showNew}>Show it</Button>
        </ActionFeedback>
      )}
      <HoldUntilFresh held={list.loading} noted={!list.facts.length}><FactList list={list} status={status} onDone={done} onStale={() => nowRef.current.reload(true)} onEditing={onEditing} focusId={focusId} /></HoldUntilFresh>
    </div>
  );
}
