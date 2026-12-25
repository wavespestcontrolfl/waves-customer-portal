// admin-ui-standard: v1
// What the forms on a staff document are made of: a page with its way back, a heading over a card to fill in, a list that is being
// written, and a name typed as a signature.
import { Children, useEffect, useRef, useState } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { RowCard } from '../protocols/SheetRows';
import { Button, Card, CardBody, Field, Input } from '../ui';
import { signedNameValid } from './common';

export function BackButton(props) {
  return <Button variant="ghost" className="gap-1 !px-2" {...props}><ChevronLeft size={18} aria-hidden />Documents</Button>;
}

/** The way out of something being written: it asks first when what was typed would be lost. */
export function useLeave(changed, onClose) {
  const { ask, dialog } = useAdminDialogs();
  const leave = async () => { if (!changed || await ask('Leave without saving?', { confirmLabel: 'Leave' })) onClose(); };
  return { leave, dialog };
}

/** One save at a time. `failed` is why the last one did not work. Its answer goes to `done`, unless the form was left meanwhile. */
export function useSave() {
  const [state, setState] = useState({}); // { busy, failed }
  const here = useRef(false);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const save = async (send, done) => {
    setState({ busy: true });
    try {
      const answer = await send();
      if (here.current) done(answer);
    } catch (failure) {
      setState({ failed: failure.message });
    }
  };
  return { ...state, save };
}

/** A form that has the page to itself. */
export function FormPage({ changed, busy, onClose, children }) {
  const { leave, dialog } = useLeave(changed, onClose);
  return (
    <div className="mx-auto w-full max-w-[816px] space-y-5">
      <div><BackButton disabled={busy} onClick={leave} /></div>
      {children}
      {dialog}
    </div>
  );
}

// With `onSubmit` it is one form with its own submit button.
export function FormCard({ title, onSubmit, children }) {
  const Body = onSubmit ? 'form' : 'div';
  const submit = onSubmit && ((event) => { event.preventDefault(); onSubmit(); });
  return (
    <section aria-label={title}>
      <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">{title}</h3>
      <Card><CardBody><Body className="space-y-4" onSubmit={submit}>{children}</Body></CardBody></Card>
    </section>
  );
}

/** A list being written: its heading with Add beside it, and a card with a row for each thing in it. */
export function ListSection({ title, addLabel, onAdd, children }) {
  return (
    <section aria-label={title}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="m-0 text-18 font-medium text-zinc-900">{title}</h3>
        <Button aria-label={addLabel} onClick={onAdd}>Add</Button>
      </div>
      {Children.count(children) > 0 && <RowCard>{children}</RowCard>}
    </section>
  );
}

/** The × that takes a row off such a list. */
export function TakeOff({ label, onClick }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className="-mr-3 flex h-11 w-11 shrink-0 items-center justify-center border-0 bg-transparent p-0 text-zinc-900 u-focus-ring">
      <X size={18} aria-hidden />
    </button>
  );
}

/** A name that signs. One word is not a full name: it says so once the person leaves the box, not while they type. */
export function SignatureName({ label, value, onChange, ...rest }) {
  const [left, setLeft] = useState(false);
  const short = left && value.trim() && !signedNameValid(value);
  return (
    <Field label={label} error={short ? 'Enter your first and last name.' : undefined}>
      <Input autoComplete="name" placeholder="First and last name" value={value} onChange={(event) => onChange(event.target.value)} onBlur={() => setLeft(true)} {...rest} />
    </Field>
  );
}
