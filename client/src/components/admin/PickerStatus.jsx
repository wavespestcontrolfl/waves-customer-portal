// admin-ui-standard: v1
import { cn } from '../ui';

const FAILED = 'Customers could not be searched. Change the text to try again.';

// The line a picker shows while its search has no rows. `search` is a usePagedSearch result.
export default function PickerStatus({ search, none, className }) {
  const line = { loading: 'Searching…', error: FAILED, done: none }[search.status];
  if (!line || search.results.length) return null;
  return <p role={search.failed ? 'alert' : 'status'} className={cn('m-0 text-14', search.failed ? 'text-alert-fg' : 'text-ink-secondary', className)}>{line}</p>;
}
