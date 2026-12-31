// admin-ui-standard: v1
// Truck photos, twice a month after a wash (owner 2026-12-27): seven tiles, a tap opens the camera, and one Save. A tap on a
// picture takes it again. The office sees them under the truck in Equipment (LastTruckPhotos.jsx).
import { useEffect, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import useTruckKit from '../../../components/tech/useTruckKit';
import { Card } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import { shrinkServicePhotoFile } from '../../../utils/imageCompression';
import { INSIDE, OUTSIDE, PHOTO_SLOTS } from './photoSlots';
import TruckSheet, { TITLE } from './TruckSheet';

// The kinds the server keeps. Named in the picker, they also make an iPhone hand over its own HEIC pictures as JPG.
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// slot -> { file, previewUrl }. A picture taken again takes the place of the one before it.
function useSlotPhotos() {
  const [photos, setPhotos] = useState({});
  const [preparing, setPreparing] = useState(0);
  const [refused, setRefused] = useState('');
  const urls = useRef([]);
  useEffect(() => () => urls.current.forEach((url) => URL.revokeObjectURL(url)), []);
  const take = async (slot, file) => {
    // Said now, not after all seven are taken.
    if (!PHOTO_TYPES.includes(file.type)) return setRefused('That picture is not a JPG, PNG or WebP. Take it again.');
    setRefused('');
    setPreparing((n) => n + 1);
    const small = await shrinkServicePhotoFile(file).catch(() => file);
    const previewUrl = URL.createObjectURL(small);
    urls.current.push(previewUrl);
    setPhotos((had) => ({ ...had, [slot]: { file: small, previewUrl } }));
    return setPreparing((n) => n - 1);
  };
  return { photos, take, refused, preparing: preparing > 0 };
}

function photosBody(truck, clientKey, photos) {
  const form = new FormData();
  form.append('check', JSON.stringify({ vehicleId: truck.id, clientKey }));
  PHOTO_SLOTS.forEach(([slot]) => form.append(`photos:${slot}`, photos[slot].file));
  return form;
}

function useSavePhotos({ truck, photos, onSaved }) {
  const [save, setSave] = useState({});
  const sent = useRef({});
  const missing = PHOTO_SLOTS.filter(([slot]) => !photos[slot]).map(([, label]) => label);
  const submit = async () => {
    if (missing.length) return setSave({ asked: true });
    setSave({ busy: true });
    // The same pictures sent again after a lost reply keep their key, so they are one set on the server.
    if (sent.current.photos !== photos) sent.current = { photos, clientKey: crypto.randomUUID() };
    try {
      await adminFetch('/tech/truck-check/photos', { method: 'POST', body: photosBody(truck, sent.current.clientKey, photos) });
      return onSaved();
    } catch (err) {
      return setSave({ error: err.message || 'Not saved. Try again.' });
    }
  };
  // Once asked for, the list gets shorter with every picture.
  const notTaken = save.asked && missing.length > 0 && `Not taken: ${missing.join(', ')}.`;
  return { save: { ...save, error: save.error || notTaken }, submit };
}

function Tile({ label, photo, busy, onTake }) {
  const pick = (event) => {
    const [file] = event.target.files;
    if (file) onTake(file);
    event.target.value = '';
  };
  return (
    <label className="relative block space-y-2 rounded-md focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--waves-ocean)]">
      <input type="file" accept={PHOTO_TYPES.join(',')} capture="environment" className="sr-only" aria-label={photo ? `Take ${label} again` : `Take ${label}`} disabled={busy} onChange={pick} />
      {photo
        ? <img src={photo.previewUrl} alt="" className="block aspect-[4/3] w-full rounded-md object-cover" />
        : <span className="box-border flex aspect-[4/3] w-full items-center justify-center rounded-md border border-dashed border-zinc-300"><Camera size={28} aria-hidden="true" className="text-ink-secondary" /></span>}
      <span className="block text-16 font-semibold text-ink-primary">{label}</span>
    </label>
  );
}

function Tiles({ title, slots, photos, busy, onTake }) {
  return (
    <section className="space-y-3">
      <h3 className={TITLE}>{title}</h3>
      <Card className="p-4">
        <div className="grid grid-cols-2 gap-3">
          {slots.map(([slot, label]) => <Tile key={slot} label={label} photo={photos[slot]} busy={busy} onTake={(file) => onTake(slot, file)} />)}
        </div>
      </Card>
    </section>
  );
}

export default function TruckPhotos({ onClose, onSaved }) {
  const kit = useTruckKit();
  const { photos, take, refused, preparing } = useSlotPhotos();
  const { save, submit } = useSavePhotos({ truck: kit.data?.truck, photos, onSaved });
  const tiles = { photos, busy: save.busy, onTake: take };
  return (
    <TruckSheet title="Truck photos" kit={kit} save={{ ...save, error: refused || save.error }} preparing={preparing} onSave={submit} onClose={onClose}
      unsaved={Object.keys(photos).length > 0 && 'Leave? These photos have not been saved.'}>
      {() => (
        <div className="space-y-6">
          <Tiles title="Outside" slots={OUTSIDE} {...tiles} />
          <Tiles title="Inside" slots={INSIDE} {...tiles} />
        </div>
      )}
    </TruckSheet>
  );
}
