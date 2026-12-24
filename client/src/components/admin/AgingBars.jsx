// admin-ui-standard: v1
import { AGING_LABELS } from "../../lib/aging-buckets";
import { BarList, CHART_ALERT, CHART_PRIMARY, CHART_WARN } from "../dashboard/chartPrimitives";

const COLORS = { days_60: CHART_WARN, days_90: CHART_WARN, over_90: CHART_ALERT };

// Money owed by age: orange after 30 days, red after 90. `amounts` and `texts` are keyed by age.
export default function AgingBars({ amounts, texts }) {
  return (
    <BarList label="Money owed by age" rows={AGING_LABELS.map(([key, label]) => (
      { key, label, amount: amounts[key] || 0, value: texts[key], color: COLORS[key] || CHART_PRIMARY }
    ))} />
  );
}
