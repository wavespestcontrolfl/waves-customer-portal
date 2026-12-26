// admin-ui-standard: v1
// The chart in a Waves AI answer (payload `chart`, server make_chart), with Pin to keep it on the Dashboard.
import { useState, useSyncExternalStore } from "react";
import SliderCard from "../dashboard/SliderCard";
import { chartSlides } from "../dashboard/asked-chart";
import { isPinned, onPinned, pinChart } from "../dashboard/pinned-charts";
import { ActionFeedback, Button } from "../ui";

export default function AskedChart({ chart }) {
  const pinned = useSyncExternalStore(onPinned, () => isPinned(chart));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const onPin = async () => {
    setSaving(true);
    setFailure("");
    try {
      await pinChart(chart);
    } catch (err) {
      setFailure(err.message);
    }
    setSaving(false);
  };
  return (
    <div className="my-3 space-y-2">
      <SliderCard title="" slides={chartSlides(chart)} />
      {failure && <ActionFeedback error>{failure}</ActionFeedback>}
      {chart.rows.length > 0 && (
        <div className="flex justify-end">
          <Button density="comfortable" loading={saving} disabled={pinned} onClick={onPin}>{pinned ? "Pinned" : "Pin"}</Button>
        </div>
      )}
    </div>
  );
}
