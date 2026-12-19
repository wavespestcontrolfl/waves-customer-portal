import { useCallback, useRef, useState } from "react";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle } from "../../../../components/ui";
import { adminFetch } from "../../../../utils/admin-fetch";
import FactCard from "./FactCard";
import FactForm from "./FactForm";
import HowItWillRead from "./HowItWillRead";
import useFactList from "./useFactList";

const STATUSES = [
  { key: "draft", label: "Drafts", empty: "No drafts waiting." },
  { key: "approved", label: "Approved", empty: "No approved facts yet." },
  { key: "retired", label: "Retired", empty: "Nothing retired." },
];

function AddDraft({ onSaved, onCancel }) {
  return (
    <Card className="mb-4">
      <CardHeader><CardTitle className="text-18">Add a draft</CardTitle></CardHeader>
      <CardBody>
        <FactForm
          mode="new"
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
  if (list.loading) return <ActionFeedback className="min-h-11">Loading facts…</ActionFeedback>;
  if (list.error && !list.facts.length) return <ActionFeedback error onRetry={list.reload}>{list.error}</ActionFeedback>;
  if (!list.facts.length) return <p className="text-ui-body text-ink-secondary">{status.empty}</p>;
  return (
    <div className="grid gap-3">
      {list.facts.map((fact) => (
        <FactCard key={fact.id} fact={fact} ownerActions={list.ownerActions} onDone={onDone} onStale={onStale} onEditing={onEditing} highlight={fact.id === focusId} />
      ))}
      {list.error && <ActionFeedback error>{list.error}</ActionFeedback>}
      {list.nextCursor && <Button variant="secondary" loading={list.loadingMore} disabled={list.refreshing} onClick={list.loadMore}>Load more</Button>}
    </div>
  );
}

export default function CompanyFactsTab({ showFeedback }) {
  const [statusKey, setStatusKey] = useState("draft");
  const [adding, setAdding] = useState(false);
  // The draft a change just made (outlined and scrolled to), and the notice offered when an open editor stopped the switch to Drafts.
  const [focusId, setFocusId] = useState(null);
  const [notice, setNotice] = useState(null);
  const editing = useRef(new Set());
  const list = useFactList(statusKey, (id) => editing.current.has(id));
  const status = STATUSES.find((item) => item.key === statusKey);

  // An action reports back later, from the render it started in. These refs hold what is true NOW: the status on screen,
  // that status's reload, and the cards with an edit form open.
  const nowRef = useRef({});
  nowRef.current = { statusKey, reload: list.reload };
  const onEditing = useCallback((id, open) => { if (open) editing.current.add(id); else editing.current.delete(id); }, []);

  // A finished action: say so, then refresh the list on screen. It switches to the status the fact moved to only when the admin is still
  // looking at the status the action started in and has no edit form open; otherwise it never moves the admin. A new draft it made
  // (focusId) is then outlined, or offered through a "Show it" notice when an open editor stopped the switch.
  const done = (message, switchTo, origin, newId) => {
    if (message) showFeedback(message);
    const here = nowRef.current.statusKey;
    const sameView = !origin || origin === here;
    const moves = switchTo && switchTo !== here && sameView && editing.current.size === 0;
    if (moves) {
      setStatusKey(switchTo);
      setFocusId(newId || null);
    } else {
      nowRef.current.reload(true);
      if (newId && switchTo && sameView) setNotice({ id: newId, status: switchTo });
    }
  };
  const showNew = () => {
    setStatusKey(notice.status);
    setFocusId(notice.id);
    setNotice(null);
  };
  const chooseStatus = (key) => {
    setStatusKey(key);
    setFocusId(null);
    setNotice(null);
  };

  return (
    <div className="max-w-[900px]">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-18 leading-[1.35] font-medium text-zinc-900">Company facts</h2>
          <p className="mt-1 text-ui-body text-ink-secondary">
            Short facts the agents may state to customers. Anyone on the team can draft one. Only the owner account approves it.
          </p>
        </div>
        <Button onClick={() => { setAdding(true); chooseStatus("draft"); }}>Add draft</Button>
      </div>

      {adding && (
        <AddDraft
          onCancel={() => setAdding(false)}
          onSaved={() => { setAdding(false); showFeedback("Draft saved."); list.reload(true); }}
        />
      )}

      <div className="mb-4 flex md:flex-wrap gap-2 u-mobile-slider" role="group" aria-label="Fact state">
        {STATUSES.map((item) => (
          <Button key={item.key} variant={item.key === statusKey ? "primary" : "secondary"} aria-pressed={item.key === statusKey} onClick={() => chooseStatus(item.key)}>
            {item.label}
          </Button>
        ))}
      </div>

      {statusKey === "approved" && !list.loading && !list.error && <HowItWillRead facts={list.facts} />}
      {notice && (
        <ActionFeedback className="mb-3">
          <span>The new draft is in Drafts. </span>
          <Button variant="secondary" onClick={showNew}>Show it</Button>
        </ActionFeedback>
      )}
      <FactList list={list} status={status} onDone={done} onStale={() => nowRef.current.reload(true)} onEditing={onEditing} focusId={focusId} />
    </div>
  );
}
