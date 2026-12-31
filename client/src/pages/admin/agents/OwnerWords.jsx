// admin-ui-standard: v1
/** The owner's own words on Agents, Waiting (owner "Okay, go." 2026-12-30): an answer to a chat's question, or what a card should
 * be instead. They wait for a chat to read them and approve nothing. */
import { useState } from "react";
import { ActionFeedback, Button, Field, Input, SwitchRow, Textarea } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

const MAX = 600;

function useSend(send, onSent) {
  const [busy, setBusy] = useState("");
  const [failed, setFailed] = useState("");
  const say = async (words, ...more) => {
    setBusy(words);
    setFailed("");
    try {
      await send(words, ...more);
      onSent();
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(""); }
  };
  return { busy, failed, say };
}

/** Pick an answer with one tap, or write one. `children` stand beside Save. A picked answer can be used again when `canKeep`. */
export function AnswerForm({ choices, canKeep, send, onSent, children }) {
  const [nextTime, setNextTime] = useState(false);
  const [words, setWords] = useState("");
  const { busy, failed, say } = useSend(send, onSent);
  return (
    <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); say(words.trim()); }}>
      {canKeep && <SwitchRow label="Use this answer next time" checked={nextTime} disabled={Boolean(busy)} onChange={setNextTime} />}
      {choices?.map((choice) => (
        <Button key={choice} type="button" variant="row" className="h-auto min-h-11 w-full whitespace-normal py-2 text-center" loading={busy === choice} disabled={Boolean(busy)} onClick={() => say(choice, nextTime)}>{choice}</Button>
      ))}
      <Field label={choices?.length ? "Or type your answer" : "Your answer"}>
        <Input maxLength={MAX} value={words} disabled={Boolean(busy)} onChange={(event) => setWords(event.target.value)} />
      </Field>
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={Boolean(busy) && busy === words.trim()} disabled={Boolean(busy) || !words.trim()}>Save answer</Button>
        {children}
      </div>
    </form>
  );
}

/** Under a card: what it should be instead. The card is not decided. */
export function SomethingDifferent({ cardId, onSent }) {
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState("");
  const { busy, failed, say } = useSend((said) => adminFetch("/admin/intelligence-bar/waiting/different", { method: "POST", body: JSON.stringify({ pending_action_id: cardId, words: said }) }), onSent);
  if (!open) return <Button variant="ghost" className="justify-self-start" onClick={() => setOpen(true)}>Ask for something different</Button>;
  return (
    <form className="mt-3 grid gap-3" onSubmit={(event) => { event.preventDefault(); say(words.trim()); }}>
      <Field label="What should it be?">
        <Textarea rows={3} maxLength={MAX} value={words} disabled={Boolean(busy)} onChange={(event) => setWords(event.target.value)} />
      </Field>
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      <Button type="submit" variant="row" className="justify-self-start" loading={Boolean(busy)} disabled={!words.trim()}>Tell Claude</Button>
    </form>
  );
}
