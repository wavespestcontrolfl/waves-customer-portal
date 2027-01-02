// admin-ui-standard: v1
// One entrance as a row: its code, and while it waits for the office, why, with Confirm.
import { useState } from 'react';
import { OpenRow } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import useOneAtATime from '../../../hooks/useOneAtATime';
import { adminFetch } from '../../../utils/admin-fetch';
import { KINDS, NOT_CONFIRMED, reason, whyConfirm, workedOn } from './gateWords';

// `shown` is the code this row shows: the server confirms that one, and no other that came since.
const confirmEntrance = ({ id, code }) => adminFetch(`/admin/neighborhood-access/entries/${id}`, { method: 'PATCH', body: JSON.stringify({ action: 'confirm', shown: code }) });

// What stands at the end of a row: the code, or a few words. More of them, or words beside a button, read better under the name.
const endOf = ({ code, instructions }, why) => code || (!why && instructions?.length <= 40 ? instructions : null);

/** A technician (`own`) reads why it waits and corrects the code under Edit. In a list of several neighborhoods the row leads with its own, `hood`, and `to` opens that one. */
export default function EntranceRow({ entry, hood, to, own = false, onChanged }) {
  const [state, setState] = useState({}); // { busy, failed }
  const once = useOneAtATime();
  const { gateLabel, accessType, instructions, markedWrongAt } = entry;
  const why = whyConfirm(entry);
  const end = endOf(entry, why);
  const worked = !hood && workedOn(entry); // In the neighborhood's pop-up, not in Review.
  const confirmIt = () => once(async () => {
    setState({ busy: true });
    try {
      await confirmEntrance(entry);
      await onChanged();
      setState({});
    } catch (error) {
      // Another code is on file by now: the row shows it before anybody confirms it.
      if (error.code === 'entry_changed') await onChanged();
      setState({ failed: `Not confirmed. ${reason(error)}` });
    }
  });
  return (
    <OpenRow name={hood ? hood.name : gateLabel} to={to} value={end} expanded={Boolean(state.failed)}
      note={<>
        {hood ? gateLabel : KINDS[accessType]}
        {instructions && instructions !== end && <span className="block whitespace-pre-line">{instructions}</span>}
        {worked && <span className="block">{worked}</span>}
        {why && !(hood && why === NOT_CONFIRMED) && <span className={markedWrongAt ? 'block text-alert-fg' : 'block'}>{why}</span>}
      </>}
      action={why && !own && <Button aria-label={`Confirm ${hood ? `${hood.name}, ` : ''}${gateLabel}`} loading={Boolean(state.busy)} onClick={confirmIt}>Confirm</Button>}>
      <ActionFeedback error className="px-4 pb-3">{state.failed}</ActionFeedback>
    </OpenRow>
  );
}
