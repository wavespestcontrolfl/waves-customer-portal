// admin-ui-standard: v1
// One row of pictures that swipes sideways (owner 2026-12-24, the Truck tab). The next tile shows at the edge, so it reads as a slider.
// On a wide screen, where nothing swipes, the tiles wrap.
import { cn } from '../ui';
import './SlideRow.css';

export default function SlideRow({ label, children }) {
  return <ul className="slide-row" aria-label={label}>{children}</ul>;
}

// A picture, its name and its one action if it has one.
export function SlideTile({ picture, name, url, bar, note, error, short = false, children }) {
  return (
    <li className="slide-tile">
      <div className="slide-picture">{picture}</div>
      <div className={cn('slide-name', short && 'text-warn-fg')}>{url ? <a href={url} target="_blank" rel="noopener noreferrer" className="slide-link">{name}</a> : name}</div>
      {bar}
      {note && <div className="text-ink-secondary u-nums">{note}</div>}
      {error && <div role="alert" className="text-alert-fg">{error}</div>}
      {children && <div className="slide-action">{children}</div>}
    </li>
  );
}
