// admin-ui-standard: v1
import { useEffect, useRef } from "react";
import { useOutletContext } from "react-router-dom";
import EmailComposer from "./EmailComposer";
import UndoSend from "./UndoSend";
import useEmailEditor from "./useEmailEditor";

// Emails one customer from any admin screen, with the same draft, send
// protections and focus trap as Communications. Render `composer` once.
export default function useEmailTo(userId, setNotice) {
  const editor = useEmailEditor(userId);
  // The address this screen put in an empty draft, or null when the draft was already there.
  const prefilled = useRef(null);
  const pending = editor.composeSending || editor.sendAttempts.compose ||
    editor.scheduling === "compose" || editor.scheduleUnconfirmed();
  function open(email) {
    if (pending) {
      setNotice("Check the pending email in Communications before writing another.");
      return;
    }
    if (editor.hasComposeDraft && editor.composeForm.to.trim().toLowerCase() !== email.toLowerCase()) {
      setNotice("Finish or discard your existing draft in Communications before emailing this customer.");
      return;
    }
    setNotice("");
    prefilled.current = editor.hasComposeDraft ? null : email;
    if (prefilled.current) editor.setComposeForm(form => ({ ...form, to: email }));
    editor.setShowCompose(true);
  }
  function setShowCompose(visible) {
    if (!visible && prefilled.current && !pending) {
      // Closing an untouched prefill must not leave a recipient in the next email.
      const { to, ...rest } = editor.composeForm;
      const untouched = to === prefilled.current && !Object.values(rest).some(Boolean) && !editor.uploadsOf().length;
      if (untouched) editor.setComposeForm(form => ({ ...form, to: "" }));
    }
    editor.setShowCompose(visible);
  }
  const composer = <>
    {editor.showCompose && <EmailComposer active editor={{ ...editor, setShowCompose }}
      onSent={() => setNotice("Email sent.")} />}
    <UndoSend editor={editor} />
  </>;
  return { open, composer };
}

// For a list: one composer for every row. Each new `request` ({ email }) opens it.
export function EmailToDialog({ request, setNotice }) {
  const { user } = useOutletContext();
  const { open, composer } = useEmailTo(user.id, setNotice);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => { openRef.current(request.email); }, [request]);
  return composer;
}
