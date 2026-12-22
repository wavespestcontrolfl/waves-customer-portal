// admin-ui-standard: v1
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import { Button, Card, SearchInput, cn } from "../../../components/ui";
import { Empty, ErrorRow, MilestoneTag, ROW, fc } from "./parts";

function PromoterRow({ promoter: p, onCopy }) {
  return <div className={cn(ROW, "flex items-center justify-between gap-3")}>
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">
        <span>{p.first_name} {p.last_name}</span> <MilestoneTag level={p.milestone_level} />
      </div>
      <div className="u-nums">{[p.customer_phone, p.referral_code].filter(Boolean).join(" · ")}</div>
      <div className="u-nums">{fc(p.available_balance_cents || 0)} available · {fc(p.pending_earnings_cents || 0)} pending</div>
      <div className="text-ink-secondary u-nums">{p.total_referrals_converted} of {p.total_referrals_sent} converted · {p.total_clicks || 0} clicks</div>
    </div>
    {p.referral_link && <Button className="shrink-0" onClick={() => onCopy(p.referral_link)}>Copy link</Button>}
  </div>;
}

export function PromotersTab({ rows, search, onSearch, busy, error, firstPageError, hasMore, onReload, onRetry, onMore, onCopy, onEnroll }) {
  return <div className="space-y-4">
    <MobileCreateAction onClick={onEnroll}>Enroll customer</MobileCreateAction>
    <SearchInput aria-label="Search promoters" className="md:max-w-md" value={search} onChange={(e) => onSearch(e.target.value)} />
    {firstPageError && <ErrorRow what="promoters" onRetry={onReload} />}
    {!firstPageError && error && <ErrorRow what="promoters" onRetry={onRetry} />}
    {!firstPageError && <Card className="overflow-hidden">
      {rows.map((p) => <PromoterRow key={p.id} promoter={p} onCopy={onCopy} />)}
      {!rows.length && !busy && !error && <Empty>{search.trim() ? "No promoters match this search" : "No promoters yet"}</Empty>}
      {busy && <Empty>Loading promoters...</Empty>}
      {!busy && !error && hasMore && <div className="p-3"><Button className="w-full" onClick={onMore}>Load more</Button></div>}
    </Card>}
  </div>;
}
