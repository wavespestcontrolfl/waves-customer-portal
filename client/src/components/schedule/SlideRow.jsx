// admin-ui-standard: v1
// A title and its things, one at a time: swipe left for the next (owner 2026-12-24, the Truck tab). "2 of 12" says where you are.
// On a wide screen, where nothing swipes, they all show.
import { Children, useState } from 'react';
import './OrderCart.css'; // the title
import './SlideRow.css';

const GAP = 16; // the row's own, in SlideRow.css

export default function SlideRow({ title, children }) {
  const [index, setIndex] = useState(0);
  const count = Children.toArray(children).length;
  const follow = ({ currentTarget: row }) => setIndex(Math.round(row.scrollLeft / (row.clientWidth + GAP)));
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <h3 className="order-cart-title">{title}</h3>
        {count > 1 && <span className="slide-count text-ink-secondary u-nums">{`${Math.min(index + 1, count)} of ${count}`}</span>}
      </div>
      <ul className="slide-row" aria-label={title} onScroll={follow}>{children}</ul>
    </>
  );
}

function SlideName({ name, url, onOpen }) {
  if (url) return <a href={url} target="_blank" rel="noopener noreferrer" className="slide-link">{name}</a>;
  if (!onOpen) return name;
  // Safari does not focus a tapped button, and what it opens gives focus back on closing.
  return <button type="button" className="slide-link slide-open" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(); }}>{name}</button>;
}

// A picture, then its name and its one action if it has one. With `onOpen` a tap anywhere on the slide opens it.
export function Slide({ picture, name, url, onOpen, bar, note, error, children }) {
  return (
    <li className="slide">
      <div className="slide-picture">{picture}</div>
      <div className="slide-words">
        <div className="slide-name"><SlideName name={name} url={url} onOpen={onOpen} /></div>
        {bar}
        {note && <div className="text-ink-secondary u-nums">{note}</div>}
        {error && <div role="alert" className="text-alert-fg">{error}</div>}
        {children && <div className="slide-action">{children}</div>}
      </div>
    </li>
  );
}
