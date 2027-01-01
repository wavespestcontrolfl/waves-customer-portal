// admin-ui-standard: v1
// Links, Gaps: sites that link to a competitor and not to us.
import { Badge, Card, CardBody, CardTitle } from "../../../components/ui";

const WEEK_MS = 7 * 86_400_000;
const isNew = (gap) => gap.created_at && Date.now() - new Date(gap.created_at) <= WEEK_MS;
const newWords = (all, high) => `${all} new this week${high > 0 ? ` (${high} high-value)` : ""}`;
const anchorWords = (text) => text && `"${text.substring(0, 40)}"`;

export default function GapsPanel({ data }) {
  const gaps = data.competitorGaps || [];
  if (gaps.length === 0) return <Card className="p-8 text-center text-ink-secondary">No competitor gaps</Card>;
  return (
    <Card>
      <CardBody>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <CardTitle>Competitor gaps ({gaps.length})</CardTitle>
          {data.newGapsSince7d > 0 && <Badge tone="accent">{newWords(data.newGapsSince7d, data.newHighValueGapsSince7d)}</Badge>}
        </div>
        <ul className="m-0 mt-2 list-none divide-y divide-x-0 divide-solid divide-zinc-200 p-0">
          {gaps.map((g, i) => (
            <li key={g.id || i} className="py-2 text-14">
              <div className="flex items-center gap-3">
                <span className="min-w-0 font-medium text-zinc-900 [overflow-wrap:anywhere]">{g.source_domain}</span>
                {isNew(g) && <Badge tone="accent">New</Badge>}
                {g.source_domain_rating > 0 && <span className="ml-auto shrink-0 text-ink-secondary u-nums">DR {g.source_domain_rating}</span>}
              </div>
              <div className="text-ink-secondary [overflow-wrap:anywhere]">
                {[`Links to ${g.competitor_domain}`, anchorWords(g.anchor_text)].filter(Boolean).join(" · ")}
              </div>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}
