// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from './Button';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from './Dialog';
import { Field } from './Field';
import { Input } from './Input';

// The one confirm step, in place of the browser's own question pop-ups:
//   const [confirm, confirmDialog] = useConfirmDialog();
//   if (!(await confirm('Remove this photo?', { confirmLabel: 'Remove' }))) return;
// Render {confirmDialog} once. `confirmLabel` names the action on the yellow
// button; `cancelLabel` renames the way out when the action is itself a "Cancel ...",
// and `cancelLabel: null` leaves one button, for a message that only needs an OK.
// `input: 'Reason'` adds a text box and resolves what was typed. It must be
// filled in unless `optional: true`; `value` fills it in beforehand and
// `inputMode: 'decimal'` opens the number keys.
// An optional alternateLabel returns the string "alternate" only on an explicit click.
// Cancel, Escape, a tap outside, a second question and leaving the screen all
// answer false (null when there is a text box).
export function useConfirmDialog() {
  const [pending, setPending] = useState(null);
  const [text, setText] = useState('');
  const pendingRef = useRef(null);

  const settle = useCallback((answer) => {
    const asked = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    asked?.resolve(answer);
  }, []);
  const cancel = useCallback(() => settle(pendingRef.current?.input ? null : false), [settle]);
  const confirm = useCallback((message, options = {}) => new Promise((resolve) => {
    cancel();
    setText(options.value || '');
    pendingRef.current = { ...options, message, resolve };
    setPending(pendingRef.current);
  }), [cancel]);
  useEffect(() => cancel, [cancel]);

  const submit = (event) => {
    event.preventDefault();
    // React bubbles a portaled form's submit to a form that opened it.
    event.stopPropagation();
    settle(pending.input ? text.trim() : true);
  };
  // Layer 1400 sits above every in-app popup (highest is 1300), so a question
  // asked from inside one is never hidden behind it.
  const confirmDialog = pending && (
    <Dialog open size="sm" layer={1400} onClose={cancel} aria-label={pending.title ? undefined : 'Confirmation'}>
      {pending.title && <DialogHeader><DialogTitle>{pending.title}</DialogTitle></DialogHeader>}
      <form onSubmit={submit}>
        <DialogBody className="grid gap-3">
          <p className="m-0 whitespace-pre-line text-ui-body text-ink-primary">{pending.message}</p>
          {pending.input && <Field label={pending.input}>
            <Input autoFocus autoComplete="off" inputMode={pending.inputMode} value={text} onChange={(event) => setText(event.target.value)} />
          </Field>}
        </DialogBody>
        <DialogFooter>
          {pending.cancelLabel !== null && <Button variant="ghost" onClick={cancel}>{pending.cancelLabel || 'Cancel'}</Button>}
          {pending.alternateLabel && <Button type="button" onClick={() => settle('alternate')}>{pending.alternateLabel}</Button>}
          <Button type="submit" disabled={Boolean(pending.input) && !pending.optional && !text.trim()}>{pending.confirmLabel || 'Confirm'}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
  return [confirm, confirmDialog];
}
