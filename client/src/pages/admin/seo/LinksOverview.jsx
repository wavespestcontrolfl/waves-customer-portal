// admin-ui-standard: v1
// Links, Overview: what needs action, the critical links, two charts and the links that were lost.
import { BarRows, ChartSlides, Exhibit } from "../../../components/dashboard/exhibits";
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { Card, CardBody, CardTitle, Table, TBody, TD, TH, THead, TR, cn } from "../../../components/ui";
import { linkTextHeadline, linkTextRows } from "../../../lib/adsHeadlines";
import { count } from "../../../lib/chartHeadlines";
import { linksHeadline } from "../../../lib/searchHeadlines";
import { formatETDate, formatETDateOnly } from "../../../lib/timezone";

// lost_reason is stamped by the weekly scan only after a crawl of the source page
// confirmed the link is gone; rows without one predate verified loss tracking.
const LOST_REASON_LABEL = {
  page_gone: "Page gone",
  link_removed: "Link removed",
  unreachable: "Site unreachable",
};

const shortDay = (day) => formatETDateOnly(day, { month: "short", day: "numeric" });

// A count is colored only when there is something to act on.
function Tile({ label, value, tone }) {
  return (
    <Card className="min-w-0 p-3 sm:p-4">
      <div className="text-14 text-ink-secondary">{label}</div>
      <div className={cn("text-22 font-semibold u-nums", value > 0 ? tone : "text-zinc-900")}>{count(value)}</div>
    </Card>
  );
}

// The API sends the newest count first; the line runs oldest to newest.
export function LinksTrend({ snapshots }) {
  const points = (snapshots || []).filter((s) => s.total_backlinks != null).reverse().map((s) => {
    const value = Number(s.total_backlinks);
    const day = shortDay(s.snapshot_date);
    return { key: s.snapshot_date, name: day, label: day, value, text: count(value), spoken: `${count(value)} links` };
  });
  if (points.length < 2) return null;
  return (
    <Exhibit headline={linksHeadline({ first: points[0].value, last: points.at(-1).value, since: points[0].label })}>
      <SmoothLine points={points} />
    </Exhibit>
  );
}

function LinkText({ types }) {
  const rows = linkTextRows(types || {});
  if (rows.length === 0) return null;
  return (
    <Exhibit headline={linkTextHeadline(types)}>
      <BarRows rows={rows} />
    </Exhibit>
  );
}

function CriticalLinks({ links }) {
  if (!links?.length) return null;
  return (
    <Card>
      <CardBody>
        <CardTitle>Critical links</CardTitle>
        <ul className="m-0 mt-2 list-none divide-y divide-x-0 divide-solid divide-zinc-200 p-0">
          {links.map((l, i) => (
            <li key={l.id || i} className="py-2 text-14 [overflow-wrap:anywhere]">
              <div className="font-medium text-zinc-900">{l.source_domain}</div>
              <div className="text-ink-secondary">
                {[l.anchor_text && `"${l.anchor_text}"`, `Toxicity ${l.toxicity_score}/100`].filter(Boolean).join(" · ")}
              </div>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}

// On a phone each row is a stack of labels: a label with nothing beside it is left out.
const CELL = "max-[1100px]:empty:!hidden";

function LostLinks({ links }) {
  if (!links?.length) return null;
  return (
    <Card>
      <CardBody>
        <CardTitle>Recently lost links</CardTitle>
        <Table layout="records" aria-label="Recently lost links" className="mt-2">
          <THead>
            <TR>
              <TH>Site</TH>
              <TH align="right">DR</TH>
              <TH>Link text</TH>
              <TH>Target</TH>
              <TH>Reason</TH>
              <TH>Lost</TH>
            </TR>
          </THead>
          <TBody>
            {links.map((l, i) => (
              <TR key={l.id || `${l.source_domain || "lost"}-${l.target_url || i}`}>
                <TD className="font-medium">{l.source_domain}</TD>
                <TD data-label="DR" align="right" className={`u-nums ${CELL}`}>{l.domain_rating || null}</TD>
                <TD data-label="Link text" className={`max-w-[160px] truncate ${CELL}`}>{l.anchor_text}</TD>
                <TD data-label="Target" className={`max-w-[200px] truncate ${CELL}`}>{l.target_url}</TD>
                <TD data-label="Reason">{LOST_REASON_LABEL[l.lost_reason] || l.lost_reason || "Not confirmed"}</TD>
                <TD data-label="Lost" className={`u-nums ${CELL}`}>{l.lost_at || l.updated_at ? formatETDate(l.lost_at || l.updated_at) : null}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

// A scan that found nothing still leaves a snapshot.
export default function LinksOverview({ data }) {
  if (![data.total, data.snapshots].flat().some(Boolean))
    return <Card className="p-8 text-center text-ink-secondary">No links scanned yet</Card>;
  return (
    <>
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        <Tile label="Critical" value={data.critical || 0} tone="text-alert-fg" />
        <Tile label="Warning" value={data.warning || 0} tone="text-warn-fg" />
        {data.velocity && <Tile label="Lost 7d" value={data.velocity.lost_7d} tone="text-alert-fg" />}
      </div>
      <CriticalLinks links={data.recentToxic} />
      <ChartSlides label="Link charts" className="empty:hidden">
        <LinksTrend snapshots={data.snapshots} />
        <LinkText types={data.anchorDistribution} />
      </ChartSlides>
      <LostLinks links={data.recentlyLost} />
    </>
  );
}
