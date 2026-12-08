import { useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui';
import DictationButton from './DictationButton';
import { getAdminAuthToken } from '../../lib/adminAuth';

const TAGS = [
  { key: 'shrubs', label: 'Shrubs / palms' },
  { key: 'fire_ants', label: 'Fire ants' },
  { key: 'bermuda', label: 'Bermuda' },
  { key: 'rodent', label: 'Rodent' },
  { key: 'termite', label: 'Termite' },
  { key: 'mosquito', label: 'Mosquito' },
  { key: 'recheck', label: 'Recheck (needs owner yes)' },
];

function compressPhoto(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read photo'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ''));
      img.onload = () => {
        const scale = Math.min(1, 1200 / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export default function SawSomethingButton({ service, disabled = false, className = '' }) {
  const [open, setOpen] = useState(false);
  const [tag, setTag] = useState('shrubs');
  const [note, setNote] = useState('');
  const [photoDataUrl, setPhotoDataUrl] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const [dictationPending, setDictationPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const fileRef = useRef(null);

  if (!service?.id) return null;

  const openModal = () => { setError(''); setSent(false); setNote(''); setPhotoDataUrl(''); setTag('shrubs'); setOpen(true); };

  const handleFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setPhotoBusy(true); setError('');
    try { setPhotoDataUrl(await compressPhoto(file)); } catch (err) { setError(err?.message || 'Could not load photo.'); } finally { setPhotoBusy(false); }
  };

  const submit = async () => {
    setSaving(true); setError('');
    try {
      const res = await fetch('/api/admin/field-ai/saw-something', {
        method: 'POST',
        headers: { Authorization: `Bearer ${getAdminAuthToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ serviceId: service.id, tag, note, photoDataUrl: photoDataUrl || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setSent(true);
    } catch (err) { setError(err?.message || 'Could not send flag right now.'); } finally { setSaving(false); }
  };

  const pendingLock = saving || photoBusy || dictationPending;

  return (
    <>
      <Button type="button" variant="ghost" className={`tech-visit-action ${className}`.trim()} disabled={disabled} onClick={openModal}>
        <Camera className="h-3.5 w-3.5 mr-1 inline" aria-hidden="true" />Saw something
      </Button>
      <Dialog open={open} onClose={() => !saving && setOpen(false)} size="sm" layer={1100}>
        <DialogHeader onClose={() => !saving && setOpen(false)}><DialogTitle>Saw something on site</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          {sent ? <ActionFeedback>Sent to office for review. No customer text or charge was sent.</ActionFeedback> : (
            <>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Issue tag">
                {TAGS.map((t) => <Button key={t.key} type="button" size="sm" variant={tag === t.key ? 'primary' : 'secondary'} onClick={() => setTag(t.key)}>{t.label}</Button>)}
              </div>
              {tag === 'recheck' && <p className="text-xs text-zinc-600">Unpaid rechecks wait for owner approval before booking.</p>}
              <div className="flex items-center gap-2">
                <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={handleFile} />
                <Button type="button" variant="secondary" size="sm" loading={photoBusy} onClick={() => fileRef.current?.click()}>
                  <Camera className="h-4 w-4 mr-1" aria-hidden="true" />{photoDataUrl ? 'Retake photo' : 'Snap photo'}
                </Button>
                {photoDataUrl && <img src={photoDataUrl} alt="Flag preview" className="h-12 w-12 rounded object-cover border border-zinc-200" />}
              </div>
              <div className="flex items-start gap-2">
                <textarea rows={2} maxLength={400} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Short note for office (optional)" aria-label="Short note for office" className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm text-zinc-900" />
                <DictationButton onAppend={(chunk) => setNote((prev) => `${prev ? `${prev} ` : ''}${chunk}`.slice(0, 400))} onPendingChange={setDictationPending} uploadServiceId={service.id} />
              </div>
              {error && <ActionFeedback error>{error}</ActionFeedback>}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={saving} onClick={() => setOpen(false)}>{sent ? 'Done' : 'Cancel'}</Button>
          {!sent && <Button type="button" loading={saving} disabled={pendingLock} onClick={submit}>Send to office</Button>}
        </DialogFooter>
      </Dialog>
    </>
  );
}
