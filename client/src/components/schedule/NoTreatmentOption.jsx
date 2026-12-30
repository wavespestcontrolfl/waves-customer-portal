// admin-ui-standard: v1
import { useEffect, useId, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui';
import TextBox, { useTextBox } from '../admin/TextBox';
import { linkSendFields } from '../admin/TextBoxTools';
import { EXPIRED_PHOTO_TEXT, hasExpiredPhoto, photosToSend } from '../admin/TextPhotos';
import useDictationPending from '../../hooks/dictationPending';
import { adminFetch } from '../../lib/adminFetch';
import { completionPhotoFromUrl } from '../../lib/completion-photo';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { bodyHasLink, stripLinkLines } from '../../lib/composerLinks';
import { postServicePhoto } from '../../lib/service-photo-recovery';
import { base64ToBlob } from '../../native/wavesAdminGlasses';
import { attachedVisitInvoice } from './visitInvoice';
import { requestReason } from '../../lib/requestReason';

// "No treatment needed" on the visit details sheet (owner 2026-12-20): the
// tech arrived and nothing was applied. One text bar, the one every staff text
// uses, holds the tech's own words and photos: they are the visit report's
// summary and photos, and "Text customer" also sends them as a text (owner
// 2026-12-26). There is no default wording. Left empty, the report gets one
// fixed sentence and the customer is sent nothing (closeout-waivers.js).
// Confirm runs up to three existing requests in order:
//
//   1. with the review box ticked, the composer's review link for this
//      customer (POST /admin/communications/customer-link), which opens the
//      Google profile of the office that serves their address;
//   2. the closeout (POST /admin/dispatch/:id/complete): inspection_only, no
//      products, no invoice, no automatic completion text and no automatic
//      review ask. `noTreatmentNeeded` tells the server no findings form comes
//      with it;
//   3. with "Text customer" ticked, the text, with the review line under it
//      (POST /admin/communications/sms, the staff composer's send).
//
// The closeout mints no invoice, so the choice is not offered on a visit that
// already carries an invoice or a prepayment.
//
// The first confirm fixes the attempt (its Idempotency-Key, its words, photos
// and review link) for the life of the sheet, so the bar locks once sent. A
// retry repeats only what has not happened yet: a closed visit is never closed
// again, and a refused text is sent again with the same words. A text whose
// send got no definite answer is never sent again from here.

// Texts over 1,600 characters are refused (sms-guard). The cap leaves room for the review line, so a
// text this bar accepts is never refused for length after the visit has closed.
const MAX_TEXT_CHARS = 1400;
const DIALOG_LAYER = 1400;

function carriesMoney(service) {
  return !!attachedVisitInvoice(service) || Number(service.prepaidAmount) > 0;
}

// An open visit closed one service at a time by this route: not a project-backed completion (its own
// closeout) and not a grouped visit (closed as a group). The step offers a text, so it needs a number to text.
function offeredFor(service, visit) {
  return visit.canCompleteService && !!service.customerPhone && !visit.projectBackedCompletion && !visit.isStoredVisitGroup && !carriesMoney(service);
}

function newAttemptKey(serviceId) {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `no-treatment-${serviceId}-${random}`;
}

async function post(path, body, headers) {
  const r = await adminFetch(path, { method: 'POST', headers, body });
  const json = await r.json().catch(() => ({}));
  if (r.ok) return json;
  const refusal = new Error(requestReason(json?.error || json?.reason, r.status, 'POST'));
  // The server answered and nothing left: a refusal before the send, or the provider's definite no.
  refusal.nothingSent = json?.deliveryOutcome ? json.deliveryOutcome === 'not_sent' : r.status < 500;
  refusal.status = r.status;
  throw refusal;
}

async function reviewLinkFor(service) {
  const link = await post('/admin/communications/customer-link', {
    kind: 'review_request', channel: 'sms', phone: service.customerPhone, customerId: service.customerId, serviceId: service.id,
  });
  if (!link.url) throw new Error('No review link came back. Untick the review link to send the text without it.');
  return { requestId: link.requestId, line: String(link.line || '').trim() || link.url };
}

// A link belongs to the text, not to the report. A line Quick Links added goes whole: a made link by its address, a
// saved one by its shape ("Our website: https://..."). From any other line only the address goes.
const LINK = String.raw`(?:https?:\/\/|\b[\w-]+(?:\.[\w-]+)+\/)\S*[^\s.,;!?)]`;
const LINK_LINE = new RegExp(String.raw`^[^\n.!?;]*:[ \t]*${LINK}[ \t]*$`, 'gim');
const ANY_URL = new RegExp(String.raw`[ \t]*${LINK}`, 'gi');
function wordsForReport({ text, links }) {
  const withoutMade = Object.values(links).reduce((words, made) => stripLinkLines(words, made.url), text);
  return withoutMade.replace(LINK_LINE, '').replace(ANY_URL, '').replace(/\n{3,}/g, '\n\n').trim();
}

const reportPhotos = (photos) => Promise.all(photos.map(async (photo, sortOrder) => ({
  ...await completionPhotoFromUrl(photo.previewUrl, photo.fileName), photoType: 'after', sortOrder,
})));

async function closeVisit(service, attempt) {
  attempt.reportPhotos ||= await reportPhotos(attempt.photos);
  const done = await post(`/admin/dispatch/${service.id}/complete`, {
    visitOutcome: 'inspection_only',
    noTreatmentNeeded: true,
    technicianNotes: attempt.text,
    customerRecap: wordsForReport(attempt),
    completionPhotos: attempt.reportPhotos,
    products: [],
    areasServiced: [],
    sendCompletionSms: false,
    requestReview: false,
  }, { 'Idempotency-Key': attempt.key });
  attempt.closed = true;
  // The closeout answers 200 even when storage refused a photo. Sending one the report already has is harmless.
  const upload = done.completionPhotoUpload;
  if (!upload?.failed && !upload?.reconcileOwed) return;
  attempt.owedPhotos = attempt.reportPhotos.map((photo) => ({
    file: new File([base64ToBlob(photo.data.split(',')[1], 'image/jpeg')], photo.name, { type: 'image/jpeg' }),
    photoType: photo.photoType, capturedAt: photo.capturedAt, expectedVisit: done.servicePhotoVisit,
  }));
}

// Puts the photos the closeout could not store on the report. Answers what to tell the tech, or nothing.
async function sendOwedPhotos(service, attempt) {
  const missing = [];
  for (const photo of attempt.owedPhotos) {
    try {
      await postServicePhoto(photo, service.id, getAdminAuthToken());
    } catch (err) {
      // Handed off: the photo is stored and the office finishes the report.
      if (err.uploadStage !== 'reconciliation_handed_off') missing.push(photo);
    }
  }
  attempt.owedPhotos = missing;
  return missing.length ? `${missing.length === 1 ? 'A photo is' : `${missing.length} photos are`} not on the report yet. Try again.` : '';
}

function textCustomer(service, attempt) {
  const { link, links, text } = attempt;
  return post('/admin/communications/sms', {
    ...linkSendFields(links, text),
    to: service.customerPhone,
    customerId: service.customerId,
    body: link ? `${text}\n\n${link.line}` : text,
    mediaAttachments: photosToSend(attempt.photos),
    ...(link?.requestId ? { reviewRequestId: link.requestId } : {}),
  });
}

// Sends the text once. Answers what to tell the tech, or nothing.
async function sendText(service, attempt) {
  if (!attempt.wantsText || attempt.sent) return '';
  if (!attempt.textUncertain) {
    try {
      attempt.sent = await textCustomer(service, attempt);
      return '';
    } catch (err) {
      if (err.nothingSent) return `The visit is complete, but the text was not sent: ${err.message}`;
      // No answer, or the provider may hold the text: a second send could reach the customer twice.
      attempt.textUncertain = true;
    }
  }
  return 'The visit is complete. The text may have gone out, so it was not sent again. Check the customer\'s messages before texting them.';
}

// Runs what is left of the attempt and records each step as it lands.
async function runAttempt(service, attempt) {
  if (attempt.wantsReviewLink && !attempt.link) attempt.link = await reviewLinkFor(service);
  if (!attempt.closed) await closeVisit(service, attempt);
  const problems = [await sendText(service, attempt), await sendOwedPhotos(service, attempt)].filter(Boolean);
  if (problems.length) throw new Error(problems.join(' '));
}

// Nothing has happened yet, and only a change can help: the review link was refused, or the server refused the words.
const canChange = (attempt, err) => !attempt.closed && ((attempt.wantsReviewLink && !attempt.link) || !attempt.reportPhotos || err.status === 422);

// The bar's draft. It is kept while the sheet is open, so Back and in again loses nothing.
function useWords({ service, isAdmin, open, sending, setError }) {
  const bodyRef = useRef('');
  const [text, showText] = useState('');
  const [photos, setPhotos] = useState([]);
  const [links, setLinks] = useState({});
  const setBody = (next) => { bodyRef.current = next; showText(next); };
  const box = useTextBox({
    audience: 'customer', phone: service.customerPhone || '', customerId: service.customerId, isAdmin, layer: DIALOG_LAYER + 10,
    draft: text, getBody: () => bodyRef.current, setBody, photos, setPhotos, links, setLinks, sending, open,
    report: (result) => setError(result && !result.ok ? result.text : ''),
  });
  return { box, links, words: text.trim() };
}

function Choices({ admin, locked, texting, setTexting, review, setReview, reviewOff }) {
  return (
    <div className="mt-4 grid gap-3">
      <Checkbox id="no-treatment-text" checked={texting} disabled={locked} onChange={(e) => setTexting(e.target.checked)} label="Text customer" />
      {admin && texting && (
        <Checkbox id="no-treatment-review" checked={review} disabled={locked || reviewOff} onChange={(e) => setReview(e.target.checked)} label="Add review link" />
      )}
    </div>
  );
}

function ConfirmStep({ service, visit, open, setOpen, onCompleted }) {
  const id = useId();
  const [texting, setTexting] = useState(false);
  const [addReviewLink, setAddReviewLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const attempt = useRef(null);
  const locked = busy || !!attempt.current;
  const { box, links, words } = useWords({ service, isAdmin: visit.adminActions, open, sending: locked, setError });
  // The review line goes under the tech's words, once: Quick Links may have put one there already.
  const reviewOff = !words || bodyHasLink(words, links.review_request?.url);
  const wantsReviewLink = texting && addReviewLink && !reviewOff;
  // Words still being transcribed have not reached the bar: completing now would leave them out.
  const speaking = useDictationPending();
  const tooLong = words.length > MAX_TEXT_CHARS;
  const waiting = [box.working && !locked, busy, speaking, tooLong, texting && box.empty, attempt.current?.textUncertain && !attempt.current.owedPhotos.length].some(Boolean);

  const confirm = async () => {
    if (texting && hasExpiredPhoto(box.photos)) { setError(EXPIRED_PHOTO_TEXT); return; }
    setBusy(true);
    setError('');
    attempt.current ||= { key: newAttemptKey(service.id), text: words, photos: box.photos, links, wantsText: texting, wantsReviewLink, owedPhotos: [] };
    try {
      await runAttempt(service, attempt.current);
      if (attempt.current.sent) box.markSent(words, attempt.current.sent);
      setOpen(false);
      onCompleted?.(service);
    } catch (err) {
      if (canChange(attempt.current, err)) attempt.current = null;
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Leaving after the visit closed (the text was refused) still tells the sheet the visit is done.
  const leave = () => {
    if (busy) return;
    setOpen(false);
    if (attempt.current?.closed) onCompleted?.(service);
  };

  return (
    <Dialog open={open} size="sm" layer={DIALOG_LAYER} onClose={leave}>
      <DialogHeader><DialogTitle>No treatment needed</DialogTitle></DialogHeader>
      <DialogBody>
        <div className="ui-label mb-2" aria-hidden="true">Visit report</div>
        <TextBox box={box} id={id} label="Visit report" />
        {tooLong && <div role="alert" className="mt-2 text-ui-caption text-alert-fg">{words.length}/{MAX_TEXT_CHARS}</div>}
        {error && <div role="alert" className="mt-2 text-ui-caption text-alert-fg">{error}</div>}
        <Choices admin={visit.adminActions} locked={locked} texting={texting} setTexting={setTexting} review={wantsReviewLink} setReview={setAddReviewLink} reviewOff={reviewOff} />
      </DialogBody>
      <DialogFooter className="grid grid-cols-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={leave}>Back</Button>
        <Button type="button" disabled={waiting} onClick={confirm}>{busy ? 'Completing' : 'Complete visit'}</Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * @param {object} props
 * @param {object} props.service        the visit (`id`, `customerId`, `customerPhone` are read)
 * @param {object} props.visit          the sheet's facts about it: `canCompleteService`, `projectBackedCompletion`,
 *                                      `isStoredVisitGroup`, `actionBusy`, `savingNote`, and `adminActions` (an admin
 *                                      login; the review link route is admin-only)
 * @param {Function} props.beforeOpen   runs the open step once the sheet's unsaved appointment note is saved
 * @param {Function} props.onActiveChange told whether the confirm step is open, so the sheet stays mounted under it
 * @param {Function} [props.onCompleted] called with `service` once the visit is closed and any text is sent
 */
export default function NoTreatmentOption({ service, visit, beforeOpen, onActiveChange, onCompleted }) {
  const [open, setOpen] = useState(false);
  // Reported only once the step has been opened, so the sheet's other flows keep their own say until then.
  const opened = useRef(false);
  useEffect(() => {
    if (!open && !opened.current) return undefined;
    opened.current = true;
    onActiveChange(open);
    return () => onActiveChange(false);
  }, [open, onActiveChange]);

  if (!offeredFor(service, visit)) return null;
  return (
    <>
      <Button
        type="button"
        density="comfortable"
        onClick={() => beforeOpen(() => setOpen(true))}
        disabled={!!visit.actionBusy || visit.savingNote}
        className="w-full"
        style={{ padding: '14px 20px', fontSize: 16 }}
      >
        No treatment needed
      </Button>
      <ConfirmStep service={service} visit={visit} open={open} setOpen={setOpen} onCompleted={onCompleted} />
    </>
  );
}
