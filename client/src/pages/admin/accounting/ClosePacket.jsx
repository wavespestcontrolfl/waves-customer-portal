// admin-ui-standard: v1
import React from "react";
import StatementView, { StatementFeedback } from "./StatementView";
import { closePacket } from "./statementModels";
import useReport from "./useReport";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

// Whether one month is ready to close: its figures, and what still needs a look.
export default function ClosePacket({ month }) {
  const ready = MONTH_RE.test(month);
  const { data, error, reload } = useReport("monthly-packet", `?month=${encodeURIComponent(month)}`, ready);
  if (!ready) return null;
  return data ? <StatementView model={closePacket(data)} /> : <StatementFeedback ready error={error} onRetry={reload} />;
}
