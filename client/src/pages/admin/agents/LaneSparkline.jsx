// admin-ui-standard: v1
import React from "react";
import { Sparkline } from "../../../components/dashboard/charts";

// The lane card's activity line: calls per ET bucket (hourly for Today,
// daily for 7 / 30 days) from the server's zero-filled spark series. The
// stroke follows the text colour so it reads in light and dark; the lane's
// attention state is carried by its badge, never by the chart.

export default function LaneSparkline({ spark = [], width = 112, height = 22 }) {
  const series = spark.map((b) => ({ value: b?.calls ?? 0 }));
  const total = series.reduce((n, p) => n + p.value, 0);
  if (series.length < 2 || total === 0) {
    return <div className="h-[22px] w-[112px] border-b border-dashed border-zinc-200" aria-label="No activity in this window" />;
  }
  return <span className="text-ink-secondary"><Sparkline series={series} width={width} height={height} stroke="currentColor" /></span>;
}
