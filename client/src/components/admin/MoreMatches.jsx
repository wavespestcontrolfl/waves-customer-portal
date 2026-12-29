// admin-ui-standard: v1
import { Button, cn } from '../ui';

// Under a list the server pages: how many are showing, and Load for the rest. A null total: there are more, not how many.
export default function MoreMatches({ shown, total, more, onMore, className }) {
  if (total !== null && shown >= total) return null;
  return (
    <div className={cn('flex flex-wrap items-center justify-between gap-2 px-3 py-2', className)}>
      <span role={more === 'failed' ? 'alert' : 'status'} className={cn('text-14', more === 'failed' ? 'text-alert-fg' : 'text-ink-secondary')}>
        {more === 'failed' ? 'Could not load more. Try again.' : total === null ? `Showing the first ${shown}` : `Showing ${shown} of ${total}`}
      </span>
      <Button type="button" density="comfortable" disabled={more === 'loading'} onClick={onMore}>
        {more === 'loading' ? 'Loading…' : 'Load'}
      </Button>
    </div>
  );
}
