// admin-ui-standard: v1
/** The owner's own words on Agents, Waiting (owner "Okay, go." 2026-12-30): an answer to a chat's question, or what a card should
 * be instead. They wait for a chat to read them and approve nothing. */
import { useState } from "react";
import { ActionFeedback, Button, Field, Input, SwitchRow, Textarea } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

const MAX = 600;

/** Pick an answer with one tap, or write one. The card saves it with `say`, so one thing at a time goes out. `children` stand beside Save.
 * A picked answer can be used again when `canKeep`. Words he writes cannot, so the switch is off while he does. */
export function AnswerForm({ choices, canKeep, busy, say, children }) {
  const [nextTime, setNextTime] = useState(false);
  const [words, setWords] = useState("");
  const keep = nextTime && !words;
  return (
    <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); say(words.trim()); }}>
      {canKeep && <SwitchRow label="Use this answer next time" checked={keep} disabled={Boolean(busy || words)} onChange={setNextTime} />}
      {choices?.map((choice) => (
        <Button key={choice} type="button" variant="row" className="h-auto min-h-11 w-full whitespace-normal py-2 text-center" loading={busy === choice} disabled={Boolean(busy)} onClick={() => say(choice, keep)}>{choice}</Button>
      ))}
      <Field label={choices?.length ? "Or type your answer" : "Your answer"}>
        <Input maxLength={MAX} value={words} disabled={Boolean(busy)} onChange={(event) => setWords(event.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={Boolean(busy) && busy === words.trim()} disabled={Boolean(busy) || !words.trim()}>Save answer</Button>
        {children}
      </div>
    </form>
  );
}

/** Under a card: what it should be instead, after what he said before (`note`). The card is not decided. */
export function SomethingDifferent({ cardId, note, onSent }) {
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const say = async (event) => {
    event.preventDefault();
    setBusy(true);
    setFailed("");
    try {
      await adminFetch("/admin/intelligence-bar/waiting/different", { method: "POST", body: JSON.stringify({ pending_action_id: cardId, words: words.trim() }) });
      onSent();
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(false); }
  };
  if (!open) return (
    <>
      {note && <p className="mb-0 mt-3 text-14 text-ink-secondary">You asked: {note.words}</p>}
      <Button variant="ghost" className="justify-self-start" onClick={() => setOpen(true)}>Ask for something different</Button>
    </>
  );
  return (
    <form className="mt-3 grid gap-3" onSubmit={say}>
      <Field label="What should it be?">
        <Textarea rows={3} maxLength={MAX} value={words} disabled={busy} onChange={(event) => setWords(event.target.value)} />
      </Field>
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      <Button type="submit" variant="row" className="justify-self-start" loading={busy} disabled={!words.trim()}>Tell Claude</Button>
    </form>
  );
}
