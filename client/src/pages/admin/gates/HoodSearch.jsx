// admin-ui-standard: v1
// Finds a neighborhood by its name: a search box, then a row for each match.
import { useEffect, useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, SearchInput } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import { plural } from './gateWords';

const WAIT_MS = 250;
// Every active neighborhood, also one that has no home and no entrance yet.
const findHoods = (words) => adminFetch(`/admin/neighborhood-access?q=${encodeURIComponent(words)}&limit=8&picker=1`);

/** `fits` leaves out what cannot be picked, and `none` says there is nothing else. */
export default function HoodSearch({ label, fits = () => true, none = 'No neighborhood matches.', onPick }) {
  const [asked, setAsked] = useState({ words: '' });
  // The answer to what was asked last: { rows } or { failed }.
  const [answer, setAnswer] = useState({});
  const words = asked.words.trim();
  const ask = (typed) => { setAnswer({}); setAsked({ words: typed }); };
  useEffect(() => {
    if (!words) return undefined;
    let current = true;
    const timer = setTimeout(async () => {
      const found = await findHoods(words).then(({ neighborhoods }) => ({ rows: neighborhoods }), () => ({ failed: true }));
      if (current) setAnswer(found);
    }, WAIT_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [asked, words]);
  const rows = answer.rows?.filter(fits);
  return (
    <div className="space-y-3">
      <SearchInput aria-label={label} value={asked.words} onChange={(event) => ask(event.target.value)} />
      {answer.failed && <ActionFeedback error onRetry={() => ask(asked.words)}>The search did not answer.</ActionFeedback>}
      {rows?.length === 0 && <ActionFeedback>{none}</ActionFeedback>}
      {rows?.length > 0 && (
        <RowCard>
          {rows.map((hood) => <OpenRow key={hood.id} name={hood.name} note={[hood.county, plural(hood.propertyCount, 'property', 'properties')].filter(Boolean).join(', ')} onOpen={() => onPick(hood)} />)}
        </RowCard>
      )}
    </div>
  );
}
