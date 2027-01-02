// admin-ui-standard: v1
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import PlanMovement from "./PlanMovement";

// Why monthly dues moved (/admin/dashboard/mrr-bridge, services/mrr-bridge.js): start, plus new, reactivated and
// expansion, minus contraction and churned, equals end to the cent. A month without customer snapshots on both
// sides can only show what was added and lost.
const gain = (label, part) => ({ label, count: part.count, amount: part.mrr, color: CHART_BAR });
const loss = (label, part) => ({ label, count: part.count, amount: -part.mrr, color: CHART_ALERT });
const total = (label, amount) => ({ label, amount, color: CHART_BAR_SOFT, total: true });

function bridgeRows(month) {
  if (month.degraded) return [gain("Added (approx.)", month.new), loss("Lost (approx.)", month.churned)];
  return [
    total("Start", month.startMrr),
    gain("New customers", month.new),
    gain("Reactivated", month.reactivated),
    gain("Expansion", month.expansion),
    loss("Contraction", month.contraction),
    loss("Churned", month.churned),
    total("End", month.endMrr),
  ];
}

export default function MrrBridgeCard({ bridge, month: picked, onMonth }) {
  return (
    <PlanMovement
      months={bridge?.months}
      month={picked}
      onMonth={onMonth}
      rowsOf={bridgeRows}
      footerOf={(month) => month.degraded && <p className="m-0 mt-3 text-14 text-ink-secondary">Approximate, at today&rsquo;s rates</p>}
    />
  );
}
