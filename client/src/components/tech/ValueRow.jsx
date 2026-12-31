// admin-ui-standard: v1
// client/src/components/tech/ValueRow.jsx
//
// One line of a Complete sheet: a number's name, and the box it is typed in.
import React, { useId } from 'react';
import { Input } from '../ui';

export default function ValueRow({ id, label, ...input }) {
  const own = useId();
  return (
    <div className="tech-value-row">
      <label htmlFor={id || own}>{label}</label>
      <Input id={id || own} className="tech-visit-control" type="number" inputMode="numeric" {...input} />
    </div>
  );
}
