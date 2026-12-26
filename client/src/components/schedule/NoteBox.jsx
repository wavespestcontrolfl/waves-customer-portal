// admin-ui-standard: v1
import { useRef, useState } from 'react';
import BoxWithTools from '../admin/BoxWithTools';
import AskBarTools from '../admin/AskBarTools';
import { TextPhotoTray } from '../admin/TextPhotos';
import DictationButton from '../tech/DictationButton';
import { adminFetch } from '../../utils/admin-fetch';
import { MAX_ATTACHMENTS, filesToImageParts } from '../../utils/ibImages';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';

/**
 * Pictures on a booking's internal note. They wait in the form and are saved once the visit is booked, beside "About this
 * home" (services/home-note-photos.js): staff only, shown to the technician at the top of the visit, never sent to the customer.
 */
export function useNotePhotos(customer) {
  const customerId = String(customer?.id || '');
  // Each picture belongs to the customer it was picked for: choosing another customer never carries it over.
  const picked = useRef([]);
  const loading = useRef(Promise.resolve());
  const [, redraw] = useState(0);
  const [error, setError] = useState('');
  const of = (home) => picked.current.filter((photo) => photo.home === home);
  const keep = (next) => { picked.current = next; redraw((n) => n + 1); };
  const add = (files) => {
    const chosen = [...files]; // the picker empties its own list right after this
    loading.current = loading.current.then(async () => {
      const { parts, failed, skipped } = await filesToImageParts(chosen, of(customerId).length);
      keep([...picked.current, ...parts.map((part) => ({ ...part, fileName: part.name, home: customerId }))]);
      setError([failed.length > 0 && `Couldn't read ${failed.join(', ')}.`, skipped > 0 && `Add up to ${MAX_ATTACHMENTS} photos.`].filter(Boolean).join(' '));
    });
    return loading.current;
  };
  const remove = (index) => { const gone = of(customerId)[index]; keep(picked.current.filter((photo) => photo !== gone)); setError(''); };
  // Waits for pictures still being read. One at a time: each save counts the home's photos. The visit is already booked, so
  // a failure is told, never thrown.
  const save = (home) => holdReloadWhileSending('note-photos', async () => {
    await loading.current;
    const lost = [];
    for (const { data, fileName } of of(home)) {
      await adminFetch(`/admin/customers/${home}/home-note/photos`, { method: 'POST', body: JSON.stringify({ data, expectedCustomerId: home }) })
        .catch((err) => lost.push(`${fileName}: ${err.message}`));
    }
    if (lost.length) showScheduleSaveNotice(['Photo not saved.', ...lost].join('\n\n'));
  });
  return { list: of(customerId), error, add, remove, save };
}

/**
 * One labeled note on a booking form: the words, with the mic (and a plus for pictures when `photos` is given) inside the
 * box. `noHome`: no customer yet, so there is nowhere to keep a picture.
 */
export default function NoteBox({ id, label, value, onChange, photos, noHome, labelStyle, style, disabled }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <label htmlFor={id} style={labelStyle}>{label}</label>
      <BoxWithTools busy tools={(
        <AskBarTools shown attaching={disabled} addAttachments={noHome ? undefined : photos?.add}>
          <DictationButton title={`Dictate ${label.toLowerCase()}`} size={38} disabled={disabled} onAppend={(words) => onChange((now) => (now.trim() ? `${now.trimEnd()} ${words}` : words))} />
        </AskBarTools>
      )}>
        <textarea id={id} data-own-mic="true" value={value} onChange={(e) => onChange(e.target.value)} rows={2} style={{ ...style, resize: 'vertical', minHeight: 60 }} />
      </BoxWithTools>
      {photos && !noHome && <TextPhotoTray attachments={photos.list} disabled={disabled} onRemove={photos.remove} />}
      {photos?.error && <p role="alert" className="text-14 text-alert-fg" style={{ margin: '6px 0 0' }}>{photos.error}</p>}
    </div>
  );
}
