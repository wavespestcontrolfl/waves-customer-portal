import { Link } from "react-router-dom";
import { Badge } from "../../components/ui";

const SCA_URL = "https://sam.gov/content/wage-determinations";

function isFederalBid(bid) {
  return bid?.source === "sam_gov" || bid?.solicitation_type === "federal";
}

export default function BidWorkflowBanners({ bid, estimate }) {
  if (!bid) return null;
  const showSca = isFederalBid(bid) && (bid.status === "new" || bid.status === "bid");
  const showWonHandoff = bid.status === "won";
  if (!showSca && !showWonHandoff) return null;

  const proposalHref = estimate?.proposal_path
    || (bid.estimate_id ? `/admin/estimates/${bid.estimate_id}/proposal` : "/admin/estimates");

  return (
    <div className="mb-4 grid gap-2" data-bid-workflow-banners>
      {showSca && (
        <div
          role="note"
          data-testid="bid-sca-reminder"
          className="flex flex-wrap items-center justify-between gap-2 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-ui-body"
        >
          <div className="min-w-0">
            <Badge tone="neutral" className="mr-2">Federal wage floor</Badge>
            <span>
              Federal service contracts over $2,500 require checking the county Service Contract Act (SCA) wage and fringe minimum before pricing labor.
            </span>
          </div>
          <a
            className="shrink-0 underline"
            href={SCA_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            Check SAM.gov wage determinations
          </a>
        </div>
      )}

      {showWonHandoff && (
        <div
          data-testid="bid-won-handoff"
          className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2.5 text-ui-body"
        >
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <Badge tone="strong">Won</Badge>
            <span className="font-medium text-zinc-900">Next steps: customer and service schedule</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Link className="underline" to={proposalHref}>
              {bid.estimate_id ? "Open linked proposal" : "Open Estimates"}
            </Link>
            <Link className="underline" to="/admin/customers">Open Customers</Link>
            <Link className="underline" to="/admin/schedule">Open Schedule</Link>
          </div>
        </div>
      )}
    </div>
  );
}
