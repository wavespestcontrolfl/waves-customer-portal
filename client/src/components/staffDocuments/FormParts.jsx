// admin-ui-standard: v1
// What the forms on a staff document are made of: a heading over a card to fill in, and a name typed as a signature.
import { useState } from 'react';
import { Card, CardBody, Field, Input } from '../ui';
import { signedNameValid } from './common';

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
