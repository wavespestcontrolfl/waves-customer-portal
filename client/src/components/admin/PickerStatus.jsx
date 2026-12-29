// admin-ui-standard: v1
import { cn } from '../ui';

// What a picker's search is doing while it has no rows to show. `search` is a usePagedSearch result.
export default function PickerStatus({ search, none, className }) {
  const line = cn('m-0 text-14 text-ink-secondary', className);
  if (search.failed) return <p role="alert" className={cn(line, 'text-alert-fg')}>Customers could not be searched. Change the text to try again.</p>;
  if (search.loading && !search.results.length) return <p role="status" className={line}>Searching…</p>;
  return search.status === 'done' && !search.results.length ? <p className={line}>{none}</p> : null;
}
