// The visit's photo window, opened from the glasses menu for one purpose.
// Damage Shield: "before" photos, and each saved one is flagged to the office.
// Callback Proof: "after" photos, the type the callback check on the server counts.
import React, { useState } from 'react';
import TechServicePhotosModal from './TechServicePhotosModal';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { ActionFeedback, Button } from '../ui';
import { requestReason } from '../../lib/requestReason';

const API = import.meta.env.VITE_API_URL || '';
const DEFAULT_DAMAGE_NOTE = 'Photo of damage that was there before the work started.';
const PURPOSES = {
  damage_shield: { photoType: 'before', title: 'Damage Shield', text: 'Before you start, take a photo of damage that is already there. Each photo also tells the office.' },
  callback_proof: { photoType: 'after', title: 'Callback Proof', text: 'After you fix the problem spot, take a photo of it.' },
};

async function flagDamagePhoto(serviceId, photo) {
  const res = await fetch(`${API}/api/tech/sos/field-flag`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${getAdminAuthToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'damage_shield', note: photo.caption || DEFAULT_DAMAGE_NOTE, serviceId, photoMediaId: photo.id }),
  });
  if (!res.ok) throw new Error(requestReason("", res.status, 'POST'));
}

export default function GlassesPurposePhotos({ purpose, visit, onClose }) {
  const { photoType, title, text } = PURPOSES[purpose];
  const [told, setTold] = useState(0);
  const [failed, setFailed] = useState([]);
  const [sending, setSending] = useState(false);
  const flag = async (photos) => {
    setSending(true);
    for (const photo of photos) {
      try {
        await flagDamagePhoto(visit.id, photo);
        setTold((n) => n + 1);
        setFailed((list) => list.filter((entry) => entry.id !== photo.id));
      } catch {
        setFailed((list) => [...list.filter((entry) => entry.id !== photo.id), photo]);
      }
    }
    setSending(false);
  };
  // He can still pick another type in the window; only a "before" photo of an open visit is damage proof.
  const onPhotoSaved = (photo) => {
    if (purpose === 'damage_shield' && photo.staged && photo.photoType === 'before') void flag([photo]);
  };
  return (
    <TechServicePhotosModal serviceId={visit.id} customerName={visit.customerName} defaultPhotoType={photoType} onPhotoSaved={onPhotoSaved} onClose={onClose}>
      <h3 className="tech-visit-section-title">{title}</h3>
      <p className="tech-visit-muted">{text}</p>
      {told > 0 && <p role="status" className="tech-visit-muted">Office told about {told === 1 ? '1 photo' : `${told} photos`}.</p>}
      {failed.length > 0 && <>
        <ActionFeedback error className="tech-visit-feedback">The photo is saved, but the office was not told.</ActionFeedback>
        <Button className="tech-visit-action tech-visit-primary" loading={sending} onClick={() => flag(failed)}>Tell the office again</Button>
      </>}
    </TechServicePhotosModal>
  );
}
