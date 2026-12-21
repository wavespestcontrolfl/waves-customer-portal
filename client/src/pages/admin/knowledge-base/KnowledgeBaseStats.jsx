import { ActionFeedback, Card, CardBody } from "../../../components/ui";

const STAT_ITEMS = [
  { key: "active", label: "Written" },
  { key: "techVisible", label: "Tech-Visible" },
  { key: "flagged", label: "Flagged" },
  { key: "stale", label: "Stale (120d+)" },
  { key: "lowConfidence", label: "Needs Review" },
];

export default function KnowledgeBaseStats({ stats, loading, error, onRetry }) {
  return (
    <section aria-label="Knowledge base totals" className="mb-3">
      <Card>
        <CardBody className="px-3.5 py-2.5">
          <dl className="m-0 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-ui-caption">
            {STAT_ITEMS.map(({ key, label }) => (
              <div key={key} className="inline-flex items-baseline gap-1.5">
                <dt className="text-ink-secondary">{label}</dt>
                <dd className="m-0 u-nums font-medium text-ink-primary">
                  {stats?.[key] ?? "—"}
                </dd>
              </div>
            ))}
          </dl>
        </CardBody>
      </Card>
      {loading && (
        <ActionFeedback className="mt-2">Loading knowledge base totals…</ActionFeedback>
      )}
      {error && (
        <ActionFeedback error onRetry={onRetry} className="mt-2">
          {error}
        </ActionFeedback>
      )}
    </section>
  );
}
