// admin-ui-standard: v1
// Finds one thing by typed words: a search box, then a row for each match.
import { useState } from 'react';
import DidYouMean, { splitApproximate } from '../../../components/admin/DidYouMean';
import MoreMatches from '../../../components/admin/MoreMatches';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, SearchInput } from '../../../components/ui';
import usePagedSearch from '../../../hooks/usePagedSearch';

/** `find` answers typed words with one page of `{ rows, total }` (usePagedSearch), and `rowOf` says one as { name, note }. `fits` leaves
 *  out what cannot be picked, and `none` says there is nothing else. */
export default function PickSearch({ label, find, rowOf, fits = () => true, none, onPick }) {
  const [words, setWords] = useState('');
  const { results, status, failed, retry, paging } = usePagedSearch({ search: words, ask: find, minLength: 1 });
  const { rows, exact, approximate } = splitApproximate(results.filter(fits));
  const card = (list) => <RowCard>{list.map((row) => <OpenRow key={row.id} {...rowOf(row)} onOpen={() => onPick(row)} />)}</RowCard>;
  const more = paging.shown < paging.total;
  return (
    <div className="space-y-3">
      <SearchInput aria-label={label} value={words} onChange={(event) => setWords(event.target.value)} />
      {failed && <ActionFeedback error onRetry={retry}>The search did not answer.</ActionFeedback>}
      {status === 'done' && !rows.length && !more && <ActionFeedback>{none}</ActionFeedback>}
      {exact.length > 0 && card(exact)}
      {approximate.length > 0 && <><DidYouMean />{card(approximate)}</>}
      <MoreMatches {...paging} />
    </div>
  );
}
