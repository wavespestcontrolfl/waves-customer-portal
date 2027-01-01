// admin-ui-standard: v1
// The insurance card of the signed-in person's own truck, to show when they are pulled over (owner 2026-12-31).
// A picture shows at once. Any other file, such as a PDF, opens with one more tap.
import { useCallback, useEffect, useState } from 'react';
import { ActionFeedback, Button } from '../../../components/ui';
import useReadAgain from '../../../hooks/useReadAgain';
import { formatETDateOnly } from '../../../lib/timezone';
import { adminFetch } from '../../../utils/admin-fetch';
import TruckSheet from './TruckSheet';

const readCard = () => adminFetch('/tech/truck-check/insurance');
const day = (date) => formatETDateOnly(date, { month: 'short', day: 'numeric', year: 'numeric' });
const NOT_OPENED = 'Could not open the card. Try again.';

function useInsuranceCard() {
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [asked, setAsked] = useState(0);
  const [round, failed] = useReadAgain();
  useEffect(() => {
    let live = true;
    readCard()
      .then((data) => live && setState({ loading: false, data, error: '' }))
      .catch((err) => {
        if (!live) return;
        setState({ loading: false, data: null, error: err.message || 'Could not load the card.' });
        failed(err);
      });
    return () => { live = false; };
  }, [asked, round, failed]);
  const reload = useCallback(() => { setState({ loading: true, data: null, error: '' }); setAsked((n) => n + 1); }, []);
  return { ...state, reload };
}

// The link works for five minutes, so the tap asks for a new one. The tab opens with the tap, or a phone would block it.
async function openCard() {
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  try {
    const { card } = await readCard();
    if (!card) throw new Error('No insurance card on file. Ask the office.');
    if (tab) tab.location.assign(card.url);
    else window.location.assign(card.url);
  } catch (err) {
    tab?.close();
    throw err;
  }
}

function Card({ card }) {
  const [state, setState] = useState({});
  const open = async () => {
    setState({ busy: true });
    try { await openCard(); setState({}); } catch (err) { setState({ error: err.message || NOT_OPENED }); }
  };
  return (
    <div className="grid gap-4">
      {card.expires && <div className={card.expired ? 'text-16 text-alert-fg' : 'text-16 text-ink-primary'}>{`${card.expired ? 'Expired' : 'Expires'} ${day(card.expires)}`}</div>}
      <Button className="w-full" loading={state.busy === true} onClick={open}>Open</Button>
      {state.error && <ActionFeedback error>{state.error}</ActionFeedback>}
      {card.picture && <img src={card.url} alt="Insurance card" className="block h-auto w-full" />}
    </div>
  );
}

export default function InsuranceCard({ onClose }) {
  const kit = useInsuranceCard();
  return (
    <TruckSheet title="Insurance card" kit={kit} onClose={onClose}>
      {() => (kit.data.card ? <Card card={kit.data.card} /> : <div className="text-ink-secondary">No insurance card on file. Ask the office.</div>)}
    </TruckSheet>
  );
}
