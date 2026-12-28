// admin-ui-standard: v1
// After Undo payment (GATE_UNDO_PAYMENT_CORRECTION): the customer already got a receipt or a message about that payment, so the office
// can text a correction. The words are already written by the server; nothing goes out unless a person presses Send. The box is the one
// every staff text uses.
import { useId, useRef, useState } from 'react';
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui';
import TextBox, { useTextBox } from './TextBox';
import useDictationPending from '../../hooks/dictationPending';
import { communicationsText, sendBellText } from '../../lib/adminBellText';

const LAYER = 400;

/** `draft`: { to, customerId, body } from POST /admin/invoices/:id/undo-payment. `onDone(sent)` closes it. */
export default function PaymentCorrectionText({ draft, onDone }) {
  const id = useId();
  const bodyRef = useRef(draft.body);
  const [body, showBody] = useState(draft.body);
  const [photos, setPhotos] = useState([]);
  const [links, setLinks] = useState({});
  const [state, setState] = useState('ready');
  const [error, setError] = useState('');
  const speaking = useDictationPending();
  const setBody = (next) => { bodyRef.current = next; showBody(next); };
  const sending = state === 'sending';
  const box = useTextBox({
    audience: 'customer', phone: draft.to, customerId: draft.customerId, isAdmin: true, layer: LAYER + 10,
    draft: body, getBody: () => bodyRef.current, setBody, photos, setPhotos, links, setLinks, sending: state !== 'ready',
    report: (result) => setError(result && !result.ok ? result.text : ''),
  });

  const send = async () => {
    setState('sending');
    setError('');
    try {
      box.markSent(body.trim(), await sendBellText(communicationsText(draft), body.trim(), {}));
      onDone(true);
    } catch (err) {
      // It may have reached the phone: a second Send could text the customer twice.
      setState(err.nothingSent ? 'ready' : 'unavailable');
      setError(err.nothingSent ? err.message : 'It may have been sent. Check Messages before you text them again.');
    }
  };
  const leave = () => { if (!sending) onDone(false); };

  return (
    <Dialog open={true} onClose={sending ? undefined : leave} layer={LAYER}>
      <DialogHeader onClose={leave} closeDisabled={sending}><DialogTitle>Payment undone. Text the customer?</DialogTitle></DialogHeader>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <div><TextBox box={box} id={id} label="Text to the customer" wordsOnly /></div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" className="min-w-11" onClick={leave} disabled={sending}>Skip</Button>
        <Button className="min-w-11" onClick={send} disabled={box.working || box.empty || speaking || state !== 'ready'} loading={sending}>Send</Button>
      </DialogFooter>
    </Dialog>
  );
}
