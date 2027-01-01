// The one informational line a staff surface shows before a collective
// series move commits ("Moves this visit and N later visits …"). Renders nothing when the
// preview is not a collective move (gate off, one-time row, same date).
import { isCollectivePreview, seriesMoveSummary } from './seriesMove';

export default function SeriesMoveNotice({
  preview,
  loading = false,
  lead = 'Recurring plan', // the button this is about, when the window has one that moves no later visits
  stale = '', // server message from a refused ack — the plan changed since
  className = '',
  style,
}) {
  if (loading && !preview) {
    return <p role="status" className={`text-14 text-ink-secondary ${className}`} style={style}>Checking the recurring plan…</p>;
  }
  if (!isCollectivePreview(preview)) return null;
  return (
    <div
      role="status"
      data-testid="series-move-notice"
      className={`rounded-[14px] border border-solid border-[var(--border-default)] bg-[var(--surface-hover)] px-3 py-2 ${className}`}
      style={style}
    >
      {stale ? (
        <p className="text-14 font-medium text-ink-primary mb-1">
          The recurring plan changed since you looked. Review the updated line and confirm again.
        </p>
      ) : null}
      <p className="m-0 text-14 text-ink-primary leading-relaxed">
        <strong className="font-medium">{lead}:</strong> {seriesMoveSummary(preview)}
      </p>
    </div>
  );
}
