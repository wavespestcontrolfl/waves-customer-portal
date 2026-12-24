// admin-ui-standard: v1
// Quotes' own charts (owner 2026-12-24): speed to lead above Leads, results above Estimates.
import { useEffect, useState } from "react";
import SliderCard from "../../../components/dashboard/SliderCard";
import { ActionFeedback } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { resultSlides, speedSlides } from "./quote-slides";

// `hidden` steps the card aside for a search, so what it found shows under the box, and keeps what it read.
function QuoteChart({ hidden, title, path, buildSlides }) {
  const [state, setState] = useState({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    adminFetch(path).then((feed) => {
      if (!Array.isArray(feed?.months)) throw new Error("unexpected answer");
      if (alive) setState({ feed });
    }).catch((error) => alive && setState({ error }));
    return () => { alive = false; };
  }, [path, attempt]);
  let body = <SliderCard title={title} slides={buildSlides(state.feed)} />;
  if (state.error) {
    body = <ActionFeedback error onRetry={() => { setState({}); setAttempt((n) => n + 1); }}>{title} could not be loaded.</ActionFeedback>;
  }
  return <div hidden={hidden} className="mb-3 min-w-0">{body}</div>;
}

export const LeadSpeedChart = ({ hidden }) => <QuoteChart hidden={hidden} title="Speed to lead" path="/admin/leads/analytics/speed" buildSlides={speedSlides} />;
export const EstimateResultsChart = ({ hidden }) => <QuoteChart hidden={hidden} title="Results" path="/admin/estimates/results" buildSlides={resultSlides} />;
