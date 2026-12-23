import { adminFetch } from "../utils/admin-fetch";
import { stopPhone } from "../components/schedule/customerMessageHref";

// Pages with prices: the office texts them, and no code is offered (owner 2026-12-21).
export const PRICE_LINK_KEYS = ["estimate", "receipt", "statement", "contract", "card_request"];

// The customer reads the title above the code, so a personal link gets its own words there.
const CODE_TITLES = {
  review_request: "Leave a Google review",
  pay_balance: "Pay your balance",
  service_report: "Your service report",
  project_report: "Your report",
  prep_guide: "Get ready for your visit",
  appointment: "Your appointment",
  reschedule: "Change your appointment",
  reservice: "Book your free re-service",
  moving: "Moving? Tell us here",
  referral: "Refer a friend",
  consultation: "Book a free consultation",
  autopay_setup: "Set up Auto Pay",
};
export const codeTitle = ({ key, name }) => CODE_TITLES[key] || name;

export const OWN_ROUTES = { reschedule: "reschedule-link", reservice: "reservice-link", moving: "moving-link" };

// Makes one customer's link to show as a code. Nothing is sent, and the server answers with the link alone.
export async function customerLinkForCode({ key, phone, customerId, serviceId }) {
  const path = OWN_ROUTES[key] || "customer-link";
  const answer = await adminFetch(`/admin/communications/${path}`, {
    method: "POST",
    body: JSON.stringify({
      phone, customerId: customerId || undefined, use: "code",
      ...(OWN_ROUTES[key] ? {} : { kind: key }), ...(serviceId ? { serviceId } : {}),
    }),
  });
  if (!answer?.url) throw new Error("No link came back, so there is no code to show.");
  return answer.url;
}

// The same, for the customer of one visit on the schedule.
export const visitLinkForCode = (visit, key) => customerLinkForCode({
  key, phone: stopPhone(visit), customerId: visit.customerId || visit.customer_id, serviceId: visit.id,
});
