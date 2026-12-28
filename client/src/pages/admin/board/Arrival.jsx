// admin-ui-standard: v1
// The end of a row on the Board: when they get there, and the weather then where it matters. Only late is red.
import { cn } from '../../../components/ui';
import { arrivalWords, weatherWords } from './routes';

export default function Arrival({ stop }) {
  return (
    <span className="block text-14 font-normal text-ink-secondary">
      <span className={cn('block', stop.late && 'font-semibold text-alert-fg')}>{arrivalWords(stop)}</span>
      {weatherWords(stop).map((words) => <span key={words} className="block">{words}</span>)}
    </span>
  );
}
