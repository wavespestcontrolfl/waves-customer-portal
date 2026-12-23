// admin-ui-standard: v1
import AdminLink from "../../../components/admin/AdminLink";
import { ActionFeedback, Badge, Card, CardBody, CardHeader, CardTitle, buttonStyles } from "../../../components/ui";
import { formatETDateTime } from "../../../lib/timezone";

const dueFormat = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };

function CallbackList({ items }) {
  return (
    <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
      {items.map(({ callId, dueAt, possible, campaign }, index) => (
        <li key={`${callId}-${index}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <div className="min-w-0 flex-1 basis-44 text-14 [overflow-wrap:anywhere]">
            <div className="font-semibold text-ink-primary">{campaign}</div>
            <span className="text-ink-secondary">Due {formatETDateTime(dueAt, dueFormat)} ET</span>
            {possible && <div className="text-ink-secondary">Possible match · verify the lead</div>}
          </div>
          <AdminLink className={buttonStyles({ variant: "primary", density: "comfortable" })}
            href={`/admin/communications#tab=calls&call=${encodeURIComponent(callId)}`}>Review call</AdminLink>
        </li>
      ))}
    </ul>
  );
}

export default function PaidCallbacksCard({ items, error, pending, onRetry }) {
  const failed = error || items === null;
  if (!failed && !items?.length) return null;
  return (
    <Card className="mb-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Paid lead callbacks</CardTitle>
        {!failed && <Badge tone="alert">{items.length} overdue</Badge>}
      </CardHeader>
      <CardBody>
        {failed ? (
          <ActionFeedback error onRetry={pending ? undefined : onRetry}>
            {pending ? "Checking paid callbacks…" : "Couldn’t check paid callbacks. Review open promises."}
          </ActionFeedback>
        ) : (
          <>
            <CallbackList items={items.slice(0, 3)} />
            {items.length > 3 && (
              <details>
                <summary className="min-h-[44px] cursor-pointer py-3 text-14 u-focus-ring">Show {items.length - 3} more</summary>
                <CallbackList items={items.slice(3)} />
              </details>
            )}
          </>
        )}
        <AdminLink href="/admin/communications#tab=owed" className={buttonStyles({ density: "comfortable", className: "mt-3 w-full no-underline md:w-auto" })}>Open promises</AdminLink>
      </CardBody>
    </Card>
  );
}
