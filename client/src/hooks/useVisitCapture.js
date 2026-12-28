// A visit's video or photos, read by AI to fill in its Complete service form (GATE_VISIT_CAPTURE; off, the server answers
// 404 and nothing shows). The work goes on if the sheet closes, and the sheet picks it up when it opens again.
import { useContext, useEffect, useRef, useState } from 'react';
import { CaptureReadingContext, NOT_READING, SheetEditedContext } from '../components/tech/FastCompleteHeaderParts';
import { completionPhotoFromUrl, prepareCompletionPhoto } from '../lib/completion-photo';
import { holdForRecapUpload } from '../lib/recapUploads';
import { saveVisitPhotos } from '../lib/glasses-stop-photos';

const MAX_BYTES = 500 * 1024 * 1024;
const MAX_PHOTOS = 10;
const READ_SIDE = 1024;
const ASK_EVERY_MS = 3000;
// How long a read holds the button that finishes the visit: a slow upload must not keep a technician at the house.
const HOLD_MS = 60 * 1000;
// The server gives a read up after two tries; past this the sheet stops asking.
const GIVE_UP_MS = 15 * 60 * 1000;
const OFF = { enabled: false, video: false, pictures: {} };
const runs = new Map();

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const messageOf = (err, fallback) => (err?.status && err.status !== 500 ? err.message : fallback);

async function whenRead(request, path, id) {
  const until = Date.now() + GIVE_UP_MS;
  while (Date.now() < until) {
    await wait(ASK_EVERY_MS);
    // A dropped connection is asked again; an answer that refuses is not.
    const { capture } = await request(`${path}/captures/${id}`).catch((err) => { if (err?.status && err.status < 500) throw err; return {}; });
    if (capture?.status === 'ready') return capture;
    if (capture?.status === 'failed') throw Object.assign(new Error(capture.problem), { status: 422 });
  }
  throw new Error('gave up');
}

// The answer with its pictures: the technician's own photos when they took them, else the ones kept from the video.
export function foundIn(capture, taken) {
  const pictureOf = (frame) => taken?.[frame - 1]
    || (capture.stills?.[frame] ? { data: capture.stills[frame], name: `visit-video-${frame}.jpg`, capturedAt: new Date().toISOString() } : null);
  return {
    note: capture.note, heard: capture.heard !== false, map: capture.map,
    places: capture.places.map(({ name, frame, pin }, place) => ({ name, pin, from: { capture: capture.id, place }, picture: pictureOf(frame)?.data || '' })),
    pictures: capture.pictures.filter(({ frame }) => pictureOf(frame)).map(({ frame, caption, slot }) => ({ ...pictureOf(frame), caption, slot })),
  };
}

// Not fetch(): the portal's security policy blocks it for a data: link.
const fileOf = ({ data, name }) => new File([Uint8Array.from(atob(data.split(',')[1]), (char) => char.charCodeAt(0))], name, { type: 'image/jpeg' });

// Each picture goes to the named photo it fits, if the sheet has that one open, and the rest onto the visit.
async function keepPictures(serviceId, pictures, onSlot) {
  const rest = [];
  for (const picture of pictures) {
    const file = fileOf(picture);
    if (!(picture.slot && await onSlot?.(picture.slot, file))) rest.push({ file, caption: picture.caption, capturedAt: picture.capturedAt });
  }
  return saveVisitPhotos(serviceId, rest);
}

/**
 * `work` is the server's name for what is filmed (visit-capture/work.js), or null for none. `onNote(text)`, `onPlaces({ places, map })`
 * and `onSlot(slot, file)`, which answers (or resolves to) whether the sheet took it, get what was found.
 */
export default function useVisitCapture({ serviceId, request, work, onNote, onPlaces, onSlot }) {
  const path = `/admin/visit-captures/visits/${serviceId}`;
  // A run belongs to its work: only the same capture picks it up again.
  const runKey = `${path}?work=${work}`;
  const [offer, setOffer] = useState(OFF);
  const [state, setState] = useState({ busy: '', error: '', retry: null });
  const live = useRef(false);
  const use = useRef();
  use.current = { onNote, onPlaces, onSlot };

  const edited = useContext(SheetEditedContext);
  const deliver = async (found) => {
    edited();
    if (found.note) use.current.onNote(found.note);
    if (found.places.length) use.current.onPlaces?.(found);
    const unsaved = await keepPictures(serviceId, found.pictures, use.current.onSlot);
    return [!found.heard && 'The talking could not be heard.', unsaved && `${unsaved} photo${unsaved === 1 ? '' : 's'} did not save. Add ${unsaved === 1 ? 'it' : 'them'} by hand.`].filter(Boolean).join(' ');
  };
  const follow = async (run) => {
    setState({ busy: run.kind, error: '', retry: null });
    const { found, error, retry } = await run.work;
    if (!live.current || runs.get(runKey) !== run) return;
    runs.delete(runKey);
    const trouble = found ? await deliver(found).catch(() => 'Some of what was found could not be added.') : '';
    if (live.current) setState({ busy: '', error: [error, trouble].filter(Boolean).join(' '), retry: retry || null });
  };
  const start = (kind, working) => {
    const run = { kind, work: working };
    runs.set(runKey, run);
    return follow(run);
  };

  const film = async (file) => {
    const ended = holdForRecapUpload();
    try {
      const { capture } = await request(`${path}/video?work=${work}`, { method: 'POST', headers: { 'Content-Type': file.type || 'video/quicktime' }, body: file });
      return { found: foundIn(await whenRead(request, path, capture.id)) };
    } catch (err) {
      return { error: messageOf(err, 'The video did not upload.'), retry: [400, 409, 413, 415].includes(err?.status) ? null : () => addVideo(file) };
    } finally { ended(); }
  };
  const addVideo = (file) => (file.size > MAX_BYTES
    ? setState({ busy: '', error: 'That video is too large. Film a shorter one.', retry: null })
    : start('video', film(file)));

  const snap = async (files) => {
    const taken = [];
    try {
      for (const file of files.slice(0, MAX_PHOTOS)) taken.push(await prepareCompletionPhoto(file));
      const photos = [];
      for (const photo of taken) photos.push((await completionPhotoFromUrl(photo.data, photo.name, READ_SIDE)).data);
      const { capture } = await request(`${path}/photos`, { method: 'POST', body: JSON.stringify({ work, photos }) });
      return { found: foundIn(capture, taken), error: files.length > MAX_PHOTOS ? `Only the first ${MAX_PHOTOS} photos were added.` : '' };
    } catch (err) {
      // The photos are kept even when they could not be read.
      return { found: { note: '', heard: true, places: [], pictures: taken }, error: messageOf(err, err?.status ? 'The photos could not be read.' : err?.message) };
    }
  };
  const addPhotos = (files) => start('photos', snap(files));

  useEffect(() => {
    if (!serviceId || !work) { setOffer(OFF); return undefined; }
    let current = true;
    Promise.resolve(request(runKey))
      .then((data) => { if (current && data?.enabled === true) setOffer({ enabled: true, video: data.video === true, pictures: data.pictures || {} }); })
      .catch(() => {});
    return () => { current = false; };
  }, [path, work]);
  useEffect(() => {
    live.current = true;
    if (runs.has(runKey)) follow(runs.get(runKey));
    return () => { live.current = false; };
    // Only another visit or work follows another run.
  }, [runKey]);

  const [, setReading] = useContext(CaptureReadingContext);
  useEffect(() => {
    if (!state.busy) return undefined;
    setReading({ ...NOT_READING, hold: `Reading the ${state.busy}` });
    const slow = setTimeout(() => setReading({ ...NOT_READING, late: [`Still reading the ${state.busy}. Finish now and ${state.busy === 'video' ? 'it is' : 'they are'} left out.`] }), HOLD_MS);
    return () => { clearTimeout(slow); setReading(NOT_READING); };
  }, [state.busy, setReading]);

  return { ...offer, ...state, addVideo, addPhotos };
}
