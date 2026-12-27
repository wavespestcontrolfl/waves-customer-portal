// admin-ui-standard: v1
import { CHART_ALERT, CHART_INK, CHART_SUCCESS, CHART_WARN } from "../../../components/dashboard/chartPrimitives";
import { mrrBridgeVerdict } from "./scorecard-metrics";
import PlanMovement from "./PlanMovement";
import Verdict from "./Verdict";

// Why monthly dues moved (/admin/dashboard/mrr-bridge, services/mrr-bridge.js): start, plus new, reactivated and
// expansion, minus contraction and churned, equals end to the cent. A month without customer snapshots on both
// sides can only show what was added and lost.
const gain = (label, part) => ({ label, count: part.count, amount: part.mrr, color: CHART_SUCCESS });
const loss = (label, part, color = CHART_ALERT) => ({ label, count: part.count, amount: -part.mrr, color });
const total = (label, amount, color = CHART_INK) => ({ label, amount, color, total: true });

function bridgeRows(month) {
  if (month.degraded) return [gain("Added (approx.)", month.new), loss("Lost (approx.)", month.churned)];
  return [
    total("Start", month.startMrr),
    gain("New customers", month.new),
    gain("Reactivated", month.reactivated),
    gain("Expansion", month.expansion),
    loss("Contraction", month.contraction, CHART_WARN),
    loss("Churned", month.churned),
    total("End", month.endMrr, month.net < 0 ? CHART_ALERT : CHART_INK),
  ];
}

export default function MrrBridgeCard({ bridge, month: picked, onMonth }) {
  return (
    <PlanMovement
      months={bridge?.months}
      month={picked}
      onMonth={onMonth}
      rowsOf={bridgeRows}
      footerOf={(month) => (
        <>
          {month.degraded && (
            <p className="m-0 mt-3 text-14 text-ink-secondary">
              Approximate: rebuilt from customer records at today&rsquo;s rates, because this month has no
              customer snapshots to compare.
            </p>
          )}
          <Verdict verdict={mrrBridgeVerdict(month)} />
        </>
      )}
    />
  );
}
