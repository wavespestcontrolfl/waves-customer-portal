// admin-ui-standard: v1
// Finds one thing by typed words: a search box, then a row for each match.
import { useEffect, useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, SearchInput } from '../../../components/ui';

const WAIT_MS = 250;

/** `find` answers typed words with rows, and `rowOf` says one as { name, note }. `fits` leaves out what cannot be picked, and `none` says
 *  there is nothing else. */
export default function PickSearch({ label, find, rowOf, fits = () => true, none, onPick }) {
  const [asked, setAsked] = useState({ words: '' });
  // The answer to what was asked last: { rows } or { failed }.
  const [answer, setAnswer] = useState({});
  const words = asked.words.trim();
  const ask = (typed) => { setAnswer({}); setAsked({ words: typed }); };
  useEffect(() => {
    if (!words) return undefined;
    let current = true;
    const timer = setTimeout(async () => {
      const found = await find(words).then((rows) => ({ rows }), () => ({ failed: true }));
      if (current) setAnswer(found);
    }, WAIT_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [asked, words, find]);
  const rows = answer.rows?.filter(fits);
  return (
    <div className="space-y-3">
      <SearchInput aria-label={label} value={asked.words} onChange={(event) => ask(event.target.value)} />
      {answer.failed && <ActionFeedback error onRetry={() => ask(asked.words)}>The search did not answer.</ActionFeedback>}
      {rows?.length === 0 && <ActionFeedback>{none}</ActionFeedback>}
      {rows?.length > 0 && <RowCard>{rows.map((row) => <OpenRow key={row.id} {...rowOf(row)} onOpen={() => onPick(row)} />)}</RowCard>}
    </div>
  );
}
