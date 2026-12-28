// admin-ui-standard: v1
import React from 'react';
import { Button } from '../ui';
import OptionalOutlineReuseBanner from './OptionalOutlineReuseBanner';

export function TreatmentZoneMapSection({ eligible, traced, hasCurrent, hasPrior, reusableOutline = null, outlineReuse, disabled, onOpen }) {
  if (!eligible) return null;
  const savedHere = traced || hasCurrent === true;
  return (
    <section className="tech-visit-choice-section" aria-label="Treatment zone map">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Treatment zone map</h3>
        {(savedHere || hasPrior) && <span className="tech-visit-muted">{savedHere ? 'Saved' : 'Prior outline on file'}</span>}
      </div>
      <OptionalOutlineReuseBanner
        reusableOutline={!savedHere ? reusableOutline : null}
        outlineReuse={outlineReuse}
        disabled={disabled}
        onEdit={onOpen}
      />
      <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" disabled={disabled} onClick={onOpen}>
        {savedHere ? 'Edit' : 'Outline'}
      </Button>
    </section>
  );
}

