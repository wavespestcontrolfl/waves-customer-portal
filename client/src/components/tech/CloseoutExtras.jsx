// client/src/components/tech/CloseoutExtras.jsx
// admin-ui-standard: v1
//
// The closeout's optional parts in one closed row: what the sheet puts in it (promises, tip, blog post), then the
// estimate and the Wrap-up. It opens itself when something needs an answer (owner 2026-12-23, mockup 6a/6b).
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { currentMark } from '../schedule/PromiseCheck';
import { closeoutExtrasStatus } from '../../lib/fast-complete-wrap-up';
import { CollapsibleWrapUp } from './FastCompleteSpeedParts';
import '../../styles/tech-workflow.css';

const NO_PROMISES = [];
const NO_MARKS = {};

// It opens each time the number of open questions goes up, and only a tap closes it: an answer never
// folds it away under the thumb. The parts stay mounted, so nothing typed is lost.
// `optional`: what else can stand in it besides the Wrap-up; with none of it there is no row. `plain`: no row, the parts
// stand open (a termite pretreatment, lib/classic-complete-sheet.js).
export default function CloseoutExtras({ wrapUp, optional = NO_PROMISES, promises = NO_PROMISES, marks = NO_MARKS, plain = false, children }) {
  const { needs, line } = closeoutExtrasStatus(wrapUp, promises.filter((promise) => !currentMark(marks, promise)).length);
  const [open, setOpen] = useState(needs > 0);
  const seen = useRef(needs);
  const bodyId = useId();
  useEffect(() => {
    if (needs > seen.current) setOpen(true);
    seen.current = needs;
  }, [needs]);
  if (!wrapUp?.enabled && !promises.length && !optional.some(Boolean)) return null;
  const parts = <>{children}<CollapsibleWrapUp wrapUp={wrapUp} /></>;
  if (plain) return parts;
  return (
    <section className="tech-extras" aria-label="Extras">
      <button type="button" className="tech-extras-row u-focus-ring" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((on) => !on)}>
        <span className="tech-extras-text">
          <span className="tech-extras-title">Extras</span>
          <span className="tech-extras-line">{line}</span>
        </span>
        <ChevronDown size={20} strokeWidth={2.2} aria-hidden="true" />
      </button>
      <div id={bodyId} className="tech-extras-body" hidden={!open}>{parts}</div>
    </section>
  );
}
