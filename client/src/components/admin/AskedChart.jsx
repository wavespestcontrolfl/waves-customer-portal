// admin-ui-standard: v1
// The chart in a Waves AI answer (payload `chart`, server make_chart), with Pin to keep it on the Dashboard.
import { useState } from "react";
import SliderCard from "../dashboard/SliderCard";
import { chartSlides } from "../dashboard/asked-chart";
import { isPinned, pinChart } from "../dashboard/pinned-charts";
import { ActionFeedback, Button } from "../ui";

export default function AskedChart({ chart }) {
  const [pin, setPin] = useState(() => ({ state: isPinned(chart) ? "done" : "none" })); // none, saving, done or failed
  const onPin = async () => {
    setPin({ state: "saving" });
    try {
      await pinChart(chart);
      setPin({ state: "done" });
    } catch (err) {
      setPin({ state: "failed", message: err.message });
    }
  };
  return (
    <div className="my-3 space-y-2">
      <SliderCard title="" slides={chartSlides(chart)} />
      {pin.state === "failed" && <ActionFeedback error>{pin.message}</ActionFeedback>}
      {chart.rows.length > 0 && (
        <div className="flex justify-end">
          <Button variant="secondary" density="comfortable" loading={pin.state === "saving"} disabled={pin.state === "done"} onClick={onPin}>{pin.state === "done" ? "Pinned" : "Pin"}</Button>
        </div>
      )}
    </div>
  );
}
