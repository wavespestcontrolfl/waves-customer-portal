// admin-ui-standard: v1
// The end of a row on the Board: when they get there, when they have to leave, and the weather then where it matters. Only what somebody has to do is red.
import { cn } from '../../../components/ui';
import { arrivalWords, leaveWords, weatherWords } from './routes';

export default function Arrival({ stop }) {
  return (
    <span className="block text-14 font-normal text-ink-secondary">
      <span className={cn('block', (stop.late || stop.left) && 'font-semibold text-alert-fg')}>{arrivalWords(stop)}</span>
      {leaveWords(stop) && <span className="block font-semibold text-alert-fg">{leaveWords(stop)}</span>}
      {weatherWords(stop).map((words) => <span key={words} className="block">{words}</span>)}
    </span>
  );
}
