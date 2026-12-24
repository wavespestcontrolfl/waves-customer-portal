import { useEffect, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';

// First stop ever at this home (server: first-visit-check.js). A misheard house
// number can be a real house, so the person at the door is the last check.
// Wrong house rings the office bell; it texts nobody and moves nothing.
export default function FirstVisitCheck({ service, onChanged }) {
  const [wrong, setWrong] = useState(service.wrongHouse === true);
  const [state, setState] = useState({ busy: false, error: '' });
  useEffect(() => { setWrong(service.wrongHouse === true); }, [service.wrongHouse]);
  if (!service.firstVisit) return null;
  const send = async (next) => {
    setState({ busy: true, error: '' });
    try {
      await adminFetch('/tech/sos/wrong-house', { method: 'POST', body: JSON.stringify({ serviceId: service.id, wrong: next }) });
      setWrong(next);
      // The route row says so too, so leaving the stop and coming back shows the same.
      onChanged?.(service.id, next);
      setState({ busy: false, error: '' });
    } catch (err) {
      setState({ busy: false, error: err.message });
    }
  };
  return (
    <div className="tf-alert" data-testid="first-visit-check">
      <strong className="tf-alert-title">{wrong ? 'Wrong house: the office has an alert' : 'First visit: check the house number'}</strong>
      <div role="status">{wrong ? 'Do not start. Call the office, not the customer, for the right address.' : service.address}</div>
      {!wrong && service.customerName && <div>Ask for {service.customerName}.</div>}
      <button type="button" className="tf-button tf-btn-outline" style={{ marginTop: 8 }} disabled={state.busy} onClick={() => send(!wrong)}>
        {wrong ? 'Undo, this is the right house' : 'Wrong house'}
      </button>
      {state.error && <div role="alert" style={{ marginTop: 6 }}>{state.error}</div>}
    </div>
  );
}
