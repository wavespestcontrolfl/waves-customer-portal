// admin-ui-standard: v1
// Report charts drawn as exhibits: one sentence that says what the chart shows, then the chart, with
// each number beside its mark and one color on the point being made. Sentence rules: lib/chartHeadlines.js.
// Motion: .waves-chart-mark, -rise and -pop in admin-waves.css; `delay` staggers the marks.
import { Card, CardBody, UiSurface, cn } from "../ui";
import { CHART_ALERT, DrawIn } from "./chartPrimitives";

export const TONE = {
  main: "var(--waves-sky)",
  navy: "var(--waves-navy)",
  pale: "color-mix(in srgb, var(--waves-sky) 35%, var(--surface-primary))",
  rest: "var(--border-strong)",
  bad: CHART_ALERT,
};

// A share of the width, as CSS.
export const at = (n) => `${Math.max(0, Math.min(100, n || 0))}%`;
// The last mark starts at 300ms and draws for 400ms, so a chart is finished within the 700ms the contract allows.
export const delay = (i, total) => ({ animationDelay: `${Math.round((i / Math.max(1, total - 1)) * 300)}ms` });

// `card={false}` inside a card that is already there, such as a folded Dashboard card.
export function Exhibit({ title, card = true, className, children }) {
  const chart = (
    <figure className={cn("m-0", !card && className)}>
      <figcaption className="waves-exhibit-title mb-4">{title}</figcaption>
      <DrawIn>{children}</DrawIn>
    </figure>
  );
  if (!card) return chart;
  return <UiSurface as={Card} density="comfortable" className={className}><CardBody>{chart}</CardBody></UiSurface>;
}
