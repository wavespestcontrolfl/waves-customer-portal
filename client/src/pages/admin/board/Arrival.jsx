// admin-ui-standard: v1
// The end of a row on the Board: when they get there. Only late is red.
import { cn } from '../../../components/ui';
import { arrivalWords } from './routes';

export default function Arrival({ stop }) {
  return <span className={cn('text-14', stop.late ? 'font-semibold text-alert-fg' : 'font-normal text-ink-secondary')}>{arrivalWords(stop)}</span>;
}
