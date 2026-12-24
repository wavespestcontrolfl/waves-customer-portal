// admin-ui-standard: v1
import { Ends } from "./GrowthColumns";
import { TONE, at } from "./exhibits";

const linePoints = (values, most) => values.map((value, i) => `${(i / Math.max(1, values.length - 1)) * 100},${100 - (value / most) * 100}`).join(" ");

// Two running totals over the same number of days, each named at its end.
export function RunningTotals({ now, before, labels }) {
  const most = Math.max(1, now.at(-1), before.at(-1));
  const top = (value) => 100 - (value / most) * 100;
  // End labels keep a line's height (14% of the plot) between them.
  const nowTop = top(now.at(-1));
  const beforeTop = top(before.at(-1));
  const gap = Math.abs(nowTop - beforeTop);
  const push = gap < 14 ? 14 - gap : 0;
  const nowLower = nowTop > beforeTop;
  const stroke = { fill: "none", vectorEffect: "non-scaling-stroke", strokeLinejoin: "round" };
  return (
    <div>
      <div className="relative mr-28 mt-3 h-44 border-0 border-b border-solid border-[var(--border-default)]">
        <svg className="waves-chart-mark absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polyline {...stroke} points={linePoints(before, most)} stroke={TONE.rest} strokeWidth="3" />
          <polyline {...stroke} points={linePoints(now, most)} stroke={TONE.main} strokeWidth="4" />
        </svg>
        <span className="u-nums absolute left-full ml-2 -translate-y-1/2 whitespace-nowrap text-14 font-semibold text-ink-primary" style={{ top: `${nowTop + (nowLower ? push : 0)}%` }}>
          {now.at(-1).toLocaleString("en-US")} now
        </span>
        <span className="u-nums absolute left-full ml-2 -translate-y-1/2 whitespace-nowrap text-14 text-ink-secondary" style={{ top: `${beforeTop + (nowLower ? 0 : push)}%` }}>
          {before.at(-1).toLocaleString("en-US")} before
        </span>
      </div>
      <Ends labels={labels} className="mr-28" />
    </div>
  );
}
