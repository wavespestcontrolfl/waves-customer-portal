// admin-ui-standard: v1
// The end of a row on the Board: when they get there, and rain when it is likely then. Only late is red.
import { cn } from '../../../components/ui';
import { arrivalWords, rainWords } from './routes';

export default function Arrival({ stop }) {
  const rain = rainWords(stop);
  return (
    <span className="block text-14 font-normal text-ink-secondary">
      <span className={cn('block', stop.late && 'font-semibold text-alert-fg')}>{arrivalWords(stop)}</span>
      {rain && <span className="block">{rain}</span>}
    </span>
  );
}
