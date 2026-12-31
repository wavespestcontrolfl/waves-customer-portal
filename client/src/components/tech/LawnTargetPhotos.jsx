// admin-ui-standard: v1
// client/src/components/tech/LawnTargetPhotos.jsx
//
// What a lawn product treats, as small photos under its name (owner 2026-12-30). A tap opens them larger in a pop-up over the sheet, and a
// tap on one shows it alone. Looking never picks the product. `targets`: `{ name, photo }` from the catalog (lawn-target-photos.js).
import React, { useState } from 'react';
import { Dialog, DialogBody, DialogHeader, DialogTitle } from '../ui';
import { PestPhotoCard, PestPhotoThumb } from './PestPhotos';

// As many as fit beside Order on a phone. The pop-up has them all.
const IN_ROW = 4;

function TargetsDialog({ name, targets, onClose }) {
  const [one, setOne] = useState(null);
  const pictured = targets.filter(({ photo }) => photo);
  const named = targets.filter(({ photo }) => !photo);
  return (
    <Dialog open size="sm" layer={1300} onClose={one ? () => setOne(null) : onClose}>
      <DialogHeader onClose={one ? () => setOne(null) : onClose}><DialogTitle>{one ? one.name : name}</DialogTitle></DialogHeader>
      <DialogBody>
        {one ? <PestPhotoCard key={one.name} photo={one.photo} name={one.name} /> : (
          <ul className="tech-target-grid">
            {pictured.map((target) => (
              <li key={target.name}>
                <PestPhotoCard photo={target.photo} name={target.name} onOpen={() => setOne(target)} />
                <span aria-hidden="true">{target.name}</span>
              </li>
            ))}
            {named.map((target) => <li key={target.name} className="tech-target-named">{target.name}</li>)}
          </ul>
        )}
      </DialogBody>
    </Dialog>
  );
}

export default function LawnTargetPhotos({ name, targets }) {
  const [open, setOpen] = useState(false);
  const pictured = (targets || []).filter(({ photo }) => photo);
  if (!pictured.length) return null;
  return (
    <>
      <button type="button" className="u-focus-ring tech-target-photos" aria-label={`What ${name} treats`} onClick={() => setOpen(true)}>
        {pictured.slice(0, IN_ROW).map((target) => <PestPhotoThumb key={target.name} photo={target.photo} size="small" />)}
      </button>
      {open && <TargetsDialog name={name} targets={targets} onClose={() => setOpen(false)} />}
    </>
  );
}
