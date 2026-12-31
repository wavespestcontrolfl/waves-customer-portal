// admin-ui-standard: v1
import { useEffect, useState } from "react";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import { ActionFeedback, Button, Card, SearchInput, cn } from "../../../components/ui";
import { HoldUntilFresh } from "../../../hooks/usePhoneListReturn";
import { Empty, ErrorRow, MilestoneTag, Phone, ROW, fc, opening } from "./parts";

function PromoterRow({ promoter: p }) {
  // "copied" shows on the button for two seconds. "failed" prints the link, to copy by hand.
  const [copy, setCopy] = useState("");
  useEffect(() => {
    if (copy !== "copied") return undefined;
    const timer = setTimeout(() => setCopy(""), 2000);
    return () => clearTimeout(timer);
  }, [copy]);
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(p.referral_link); // asked inside the tap itself: Safari refuses a later call
      setCopy("copied");
    } catch {
      setCopy("failed"); // refused, or this page has no clipboard
    }
  };
  // Money and results print only when there are some: most members have neither yet.
  const money = [[p.available_balance_cents, "available"], [p.pending_earnings_cents, "pending"]]
    .filter(([cents]) => cents > 0).map(([cents, label]) => `${fc(cents)} ${label}`).join(" · ");
  return <div className={cn(ROW, "flex items-center justify-between gap-3")}>
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">
        <span>{p.first_name} {p.last_name}</span> <MilestoneTag level={p.milestone_level} />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 u-nums">{p.customer_phone && <Phone number={p.customer_phone} />}{p.referral_code}</div>
      {money && <div className="u-nums">{money}</div>}
      {p.total_referrals_sent > 0 && <div className="text-ink-secondary u-nums">{p.total_referrals_converted} of {p.total_referrals_sent} converted</div>}
      {copy === "failed" && <ActionFeedback error>Could not copy. The link is {p.referral_link}</ActionFeedback>}
    </div>
    {p.referral_link && <Button className="min-w-[5.5rem] shrink-0" onClick={copyLink}>{copy === "copied" ? "Copied" : "Copy"}</Button>}
  </div>;
}

// held: the rows are the last copy, and the server has not answered yet.
// children: the payout requests, drawn between the Enroll button and the search.
export function PromotersTab({ rows, held, search, onSearch, busy, error, firstPageError, hasMore, onReload, onRetry, onMore, onEnroll, children }) {
  // The one line under the rows: still loading, or a search that found nobody. With no rows and no line, the list is left out.
  const noMatch = !rows.length && !error && search.trim();
  const line = busy ? "Loading promoters..." : noMatch && "No promoters match this search";
  return <div className="space-y-4">
    <MobileCreateAction onClick={opening(onEnroll)}>Enroll customer</MobileCreateAction>
    <HoldUntilFresh noted held={held}>{children}</HoldUntilFresh>
    <SearchInput aria-label="Search promoters" className="md:max-w-md" value={search} onChange={(e) => onSearch(e.target.value)} />
    {firstPageError && <ErrorRow what="promoters" onRetry={onReload} />}
    {!firstPageError && error && <ErrorRow what="promoters" onRetry={onRetry} />}
    {!firstPageError && (rows.length > 0 || line) && <HoldUntilFresh held={held}><Card className="overflow-hidden">
      {rows.map((p) => <PromoterRow key={p.id} promoter={p} />)}
      {line && <Empty>{line}</Empty>}
      {!busy && !error && hasMore && <div className="p-3"><Button className="w-full" onClick={onMore}>Load</Button></div>}
    </Card></HoldUntilFresh>}
  </div>;
}
