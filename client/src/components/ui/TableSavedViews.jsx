// admin-ui-standard: v1
import React, { useState } from 'react';
import { ActionFeedback } from './ActionFeedback';
import { Button } from './Button';
import { useConfirmDialog } from './ConfirmDialog';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from './Dialog';
import { Field } from './Field';
import { Input } from './Input';
import { Select } from './Select';

export function TableSavedViews({ label, controller, onApply = controller.applyView }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [message, setMessage] = useState('');
  const [unexpectedError, setUnexpectedError] = useState('');
  const [pending, setPending] = useState('');
  const [confirm, confirmDialog] = useConfirmDialog();
  const selected = controller.views.find((view) => view.id === selectedId);
  if (!controller.available) return null;

  // `done` names the running action, and what did not happen when it fails.
  const run = async (done, action) => {
    setMessage('');
    setUnexpectedError('');
    setPending(done);
    try {
      return await action();
    } catch {
      setUnexpectedError(`The view could not be ${done}. Try again.`);
      return null;
    } finally { setPending(''); }
  };
  const save = async (event) => {
    event.preventDefault();
    if (pending || !(await run('saved', () => controller.saveView(name)))) return;
    setMessage('View saved.');
    setOpen(false);
  };
  const apply = async () => {
    if (pending || !(await run('applied', () => onApply(selected.id)))) return;
    setMessage(`View “${selected.name}” applied.`);
    setOpen(false);
  };
  const remove = async () => {
    if (pending || !(await confirm(`Delete the view “${selected.name}”?`, { confirmLabel: 'Delete view' }))) return;
    if (!(await run('deleted', () => controller.removeView(selected.id)))) return;
    setSelectedId('');
    setMessage('View deleted.');
  };
  const feedback = controller.error || unexpectedError
    ? <ActionFeedback error>{controller.error || unexpectedError}</ActionFeedback>
    : message && <ActionFeedback>{message}</ActionFeedback>;

  return <>
    <Button variant="ghost" disabled={Boolean(pending)} aria-label={`${label} saved views`} aria-haspopup="dialog" aria-expanded={open}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        setName('');
        setSelectedId('');
        setMessage('');
        setUnexpectedError('');
        setOpen(true);
        void controller.refreshViews();
      }}>Views</Button>
    {!open && feedback && <div className="basis-full">{feedback}</div>}
    <Dialog open={open} onClose={() => { if (!pending) setOpen(false); }} size="sm">
      <DialogHeader><DialogTitle>{label} saved views</DialogTitle></DialogHeader>
      <form onSubmit={save}>
        <DialogBody>
          <p className="mb-4 text-ui-body text-ink-secondary">Saved in this browser only.</p>
          {controller.catalogLoading ? <p className="text-ui-body text-ink-secondary" role="status">Loading saved views…</p>
            : controller.views.length ? <div className="grid gap-3">
            <Field label="Saved view">
              <Select aria-label={`${label} saved view`} value={selected?.id || ''} disabled={Boolean(pending)} onChange={(event) => setSelectedId(event.target.value)}>
                <option value="">Choose a view</option>
                {controller.views.map((view) => <option key={view.id} value={view.id}>{view.name}</option>)}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Button className="w-full" loading={pending === 'applied'} disabled={Boolean(pending) || !selected} onClick={apply}>Use view</Button>
              <Button variant="ghost" className="w-full" loading={pending === 'deleted'} disabled={Boolean(pending) || !selected} onClick={remove}>Delete view</Button>
            </div>
          </div> : <p className="text-ui-body text-ink-secondary">No saved views yet.</p>}
          <div className="mt-4 border-t border-zinc-200 pt-4">
            <Field label="View name">
              <Input value={name} disabled={Boolean(pending) || controller.catalogLoading} onChange={(event) => setName(event.target.value)} maxLength={64} required autoComplete="off" />
            </Field>
          </div>
          {feedback && <div className="mt-3">{feedback}</div>}
        </DialogBody>
        <DialogFooter>
          <Button disabled={Boolean(pending)} onClick={() => setOpen(false)}>Done</Button>
          <Button type="submit" loading={pending === 'saved'} disabled={Boolean(pending) || controller.catalogLoading || !name.trim()}>Save current view</Button>
        </DialogFooter>
      </form>
    </Dialog>
    {confirmDialog}
  </>;
}
