// admin-ui-standard: v1
import { formatETDate, formatETTime } from "../../lib/timezone";

// How the Bid Desk names a bid, its source, its status and its dates, for the list and for the open bid.
export const STATUS_LABEL = { new: "New", bid: "Bid", no_bid: "No bid", submitted: "Submitted", won: "Won", lost: "Lost" };
// An undecided bid whose title does not name our work is one to check.
export const statusOf = (bid) => (bid.trade_unclear && bid.status === "new" ? "Check" : STATUS_LABEL[bid.status] || bid.status);
export const SOURCE_LABEL = {
  buildingconnected: "BuildingConnected", procore: "Procore", gov_email: "Government / portal", email_subject: "Email subject", manual: "Marked by hand", sam_gov: "SAM.gov", bluebook: "Blue Book",
};

// A date stored at 23:59 ET came from a date with no time; it is shown as a date only.
export function dueText(value) {
  if (!value) return "Not set";
  const at = new Date(value);
  const date = formatETDate(at, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const time = formatETTime(at);
  return time === "11:59 PM" ? date : `${date} at ${time}`;
}

export function daysText(days) {
  if (days == null) return "";
  if (days < 0) return `${-days} ${days === -1 ? "day" : "days"} ago`;
  if (days === 0) return "Today";
  return `${days} ${days === 1 ? "day" : "days"}`;
}

export const titleOf = (bid) => (bid.project_title
  ? (bid.package_name ? `${bid.project_title}: ${bid.package_name}` : bid.project_title)
  : bid.first_subject || "(no subject)");
export const buyerOf = (bid) => bid.gc_or_agency || bid.buyer_name || bid.first_from_name || bid.first_from_address || "";

const TRADE_LABEL = { termite: "Termite", pest: "Pest", lawn: "Lawn", tree_shrub: "Tree & shrub", other: "Not our trade" };
export const tradeOf = (bid) => (bid.trades?.length ? bid.trades.map((trade) => TRADE_LABEL[trade] || trade).join(", ") : "Trade unclear");
