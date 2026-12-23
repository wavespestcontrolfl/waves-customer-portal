// The phone schedule's gauge (owner 2026-12-22): a row of short segments, the first `filled` in ocean blue. `rest` styles
// the others: "past" (Waves yellow, time beyond the window) or "empty" (nothing left there). The words beside it say the same.
export const SEGMENTS = 8;

export default function SegmentBar({ filled, rest = 'empty', end = null }) {
  return (
    <div className="phone-gauge" aria-hidden="true">
      {Array.from({ length: SEGMENTS }, (_, i) => <span key={i} data-segment={i < filled ? 'filled' : rest} />)}
      {end}
    </div>
  );
}
