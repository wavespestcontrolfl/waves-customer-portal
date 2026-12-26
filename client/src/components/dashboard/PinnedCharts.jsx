// admin-ui-standard: v1
// The charts pinned from the Waves AI bar, at the end of the Dashboard's first screen. Nothing pinned, nothing shown.
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, useConfirmDialog } from "../ui";
import SliderCard from "./SliderCard";
import { chartSlides, saysItsName } from "./asked-chart";
import { loadPinned, onPinned, unpinChart } from "./pinned-charts";

const slidesOf = ({ title, chartSpec, rows, fields, error }) => (error
  ? [{ name: title, say: "Could not load", tone: "bad" }]
  : chartSlides({ spec: { ...chartSpec, title }, rows, fields }));

// The name stands over the headline only when the headline does not say what is measured.
function PinnedCard({ chart }) {
  const slides = slidesOf(chart);
  return <SliderCard title={!chart.error && saysItsName(slides, chart.title) ? "" : chart.title} slides={slides} />;
}

export default function PinnedCharts() {
  const [charts, setCharts] = useState([]);
  const [failed, setFailed] = useState(false);
  const [unpinning, setUnpinning] = useState({ id: null }); // { id, message } once the server refused
  const [confirm, confirmDialog] = useConfirmDialog();
  const latest = useRef(0); // only the newest read is shown
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await loadPinned();
      if (mine === latest.current) { setCharts(next); setFailed(false); }
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); return onPinned(load); }, [load]);

  const unpin = async ({ id, title }) => {
    if (!(await confirm(`Unpin "${title}"?`, { confirmLabel: "Unpin" }))) return;
    setUnpinning({ id });
    try {
      await unpinChart(id); // and the list is read again, so a read sent before the delete cannot bring it back
      setCharts((shown) => shown.filter((chart) => chart.id !== id));
      setUnpinning({ id: null });
    } catch (err) {
      setUnpinning({ id, message: err.message });
    }
  };
  const busy = unpinning.id !== null && !unpinning.message;

  return (
    <>
      {failed && <ActionFeedback error onRetry={load}>Pinned charts could not be loaded.</ActionFeedback>}
      {charts.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2">
          {charts.map((chart) => (
            <div key={chart.id} className="min-w-0 space-y-2">
              <PinnedCard chart={chart} />
              {unpinning.id === chart.id && unpinning.message && <ActionFeedback error>Could not unpin: {unpinning.message}</ActionFeedback>}
              <div className="flex justify-end">
                <Button variant="ghost" density="comfortable" loading={unpinning.id === chart.id && busy} disabled={busy} aria-label={`Unpin ${chart.title}`} onClick={() => unpin(chart)}>Unpin</Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {confirmDialog}
    </>
  );
}
