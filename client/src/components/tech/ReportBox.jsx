// admin-ui-standard: v1
//
// The WDO and slab certificate forms' boxes (owner 2026-12-24): the name of each box is inside it, above its answer,
// and a question with two answers is two buttons.
import React from 'react';
import { Button, cn } from '../ui';
import ProjectFindingFieldInput from './ProjectFindingFieldInput';
import { boxLabel, boxSection, choiceLabel } from '../../lib/officialFormLabels';
import '../../styles/tech-workflow.css';

export function ReportBox({ id, label, action, note, noteError, children }) {
  return (
    <div className="grid gap-1.5">
      <div className="report-box">
        {label && (
          <div className="flex items-center justify-between gap-2">
            <label id={`${id}-label`} className="ui-label text-ink-secondary" htmlFor={id}>{label}</label>
            {action}
          </div>
        )}
        {children}
      </div>
      {note && <p className={cn('m-0', noteError ? 'text-alert-fg' : 'text-ink-secondary')}>{note}</p>}
    </div>
  );
}

function TwoAnswers({ id, options, value, onChange }) {
  return (
    <div id={id} role="group" aria-labelledby={`${id}-label`} className="mt-1 grid grid-cols-2 gap-2">
      {options.map((option) => (
        <Button key={option} className="report-answer" aria-pressed={value === option} onClick={() => onChange(option)}>
          {choiceLabel(option)}
        </Button>
      ))}
    </div>
  );
}

export function ReportBoxRow({ field, previous, id, note, noteError, ...control }) {
  const twoAnswers = field.type === 'select' && field.options?.length === 2 && field.options.every((option) => typeof option === 'string');
  return (
    <>
      {field.section !== previous?.section && <h3 className="m-0 mt-3 text-16 font-semibold">{boxSection(field.section)}</h3>}
      <ReportBox {...{ id, note, noteError }} label={field.label !== field.section && boxLabel(field)}>
        {twoAnswers
          ? <TwoAnswers id={id} options={field.options} value={control.value} onChange={control.onChange} />
          : <ProjectFindingFieldInput field={field} id={id} name={`findings.${field.key}`} {...control} />}
      </ReportBox>
    </>
  );
}
