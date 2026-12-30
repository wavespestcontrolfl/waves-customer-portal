// admin-ui-standard: v1
// The Details block of an open lead. The row above already shows the name, contact, service, stage and source, so none
// of those repeat here (admin UI contract, rules 15 and 22).
import { quizAnswerLine } from "../../lib/leadQuizAnswers";
import { leadAddressUnverifiedNotice } from "../../lib/leadAddressUnverified";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { Button } from "../ui";
import LeadHeardAbout from "./LeadHeardAbout";
import { profileTown } from "./LeadSourceCell";
import { LeadVisitDisclosure } from "./SourceVisitLinks";

// Declared "when do you want this handled?" from the marketing-site quote
// forms (extracted_data.timeline, server/services/lead-timeline.js). The
// urgency badge already reflects it; this is the customer's own wording.
const TIMELINE_LABELS = {
  now: "Today / ASAP",
  this_week: "This week",
  this_month: "This month",
  browsing: "Just pricing it out",
};

// extracted_data arrives as jsonb or a string depending on the endpoint.
function parseLeadExtractedData(raw) {
  if (!raw) return {};
  try {
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

// preferred_date_time is an ET wall-clock string with NO timezone
// ("2026-04-20T14:00" — the call extraction stores Eastern local time).
// Don't route it through new Date(): a non-Eastern browser would reinterpret
// the zone. Format the stated wall clock directly and label it ET.
function fmtPreferredDateTime(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value));
  if (!m) return String(value);
  const [, y, mo, d, h, min] = m;
  const hour = Number(h);
  return `${Number(mo)}/${Number(d)}/${y}, ${hour % 12 || 12}:${min} ${hour >= 12 ? "PM" : "AM"} ET`;
}

// leads.address may hold either a street-only line or a fully composed
// "street, City, FL zip" string depending on which intake path wrote the row —
// only append the city/zip that aren't already present.
export function formatLeadAddress(lead) {
  const address = String(lead.address || "").trim();
  const city = String(lead.city || "").trim();
  const zip = String(lead.zip || "").trim();
  if (!address) return [city, zip].filter(Boolean).join(", ");
  const segments = address.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const parts = [address];
  if (city && !segments.includes(city.toLowerCase())) parts.push(city);
  if (zip && !segments.some((seg) => seg.split(/\s+/).includes(zip))) parts.push(zip);
  return parts.join(", ");
}

// Extra properties the visitor asked to have covered — the call-extraction
// pipeline's extracted_data.additional_properties shape, which the quote-funnel
// web capture also writes. Capture-only; each one is follow-up-quoted manually.
function additionalProperties({ additional_properties: list }) {
  if (!Array.isArray(list)) return [];
  const clean = (v) => String(v || "").trim();
  return list
    .map((p) => {
      if (typeof p === "string") return p.trim();
      if (!clean(p?.address_line1)) return "";
      const region = [p.state, p.zip].map(clean).filter(Boolean).join(" ");
      return [p.address_line1, p.address_line2, p.city, region].map(clean).filter(Boolean).join(", ");
    })
    .filter(Boolean);
}

function warrantyText({ builder_warranty_provider: provider, builder_warranty_expires_on: expires }) {
  return [provider, expires && `expires ${formatETDateOnly(expires, { month: "short", day: "numeric", year: "numeric" })}`]
    .filter(Boolean)
    .join(", ");
}

/** One labeled fact, or nothing when the lead does not have it. */
function Fact({ label, children }) {
  if (!children) return null;
  return <div>{label}: <span className="text-zinc-900">{children}</span></div>;
}

// Phone, email and address are under the name (PersonRow ContactLines). This is what they leave out.
function LeadPlaces({ lead, extracted }) {
  const unverified = leadAddressUnverifiedNotice(lead);
  return (
    <div className="space-y-2 empty:hidden">
      {unverified && <div className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-14 text-amber-900">{unverified}</div>}
      <Fact label="Also cover">{additionalProperties(extracted).join("; ")}</Fact>
    </div>
  );
}

// The home as the draft was priced on it, with the pool cage.
function homeSize({ measurements: m } = {}) {
  if (!m) return "";
  const feet = (n) => `${Math.round(n).toLocaleString()} sq ft`;
  return [
    m.homeSqFt > 0 && feet(m.homeSqFt),
    m.lotSqFt > 0 && `${feet(m.lotSqFt)} lot`,
    m.features?.poolCage && (m.features.poolCageSqft > 0 ? `${feet(m.features.poolCageSqft)} pool cage` : "pool cage"),
  ].filter(Boolean).join(", ");
}

/** What a lead asked for. */
export function LeadRequest({ lead }) {
  const extracted = parseLeadExtractedData(lead.extracted_data);
  const quiz = quizAnswerLine(extracted.quiz);
  const quote = [
    extracted.quote_requested && "Quote requested on call",
    extracted.quote_promised && "Quote promised to caller",
  ].filter(Boolean).join(" · ");
  // The row shows the catalog's name for the service; this is what the lead asked for.
  const asked = lead.service_display && lead.service_display !== lead.service_interest && lead.service_interest;
  return (
    <div className="space-y-2 empty:hidden">
      {quote && <div className="font-medium text-zinc-900">{quote}</div>}
      {lead.transcript_summary && <p className="m-0 text-zinc-900">{lead.transcript_summary}</p>}
      <Fact label="Concerns">{extracted.pain_points}</Fact>
      <Fact label="Asked for">{asked}</Fact>
      {quiz && <div>{quiz.name}{quiz.answers ? ": " : ""}<span className="text-zinc-900">{quiz.answers}</span></div>}
      <Fact label="Home">{homeSize(lead.estimate_preview || undefined)}</Fact>
      <Fact label="Wants service">{TIMELINE_LABELS[extracted.timeline]}</Fact>
      <Fact label="Preferred time">{extracted.preferred_date_time && fmtPreferredDateTime(extracted.preferred_date_time)}</Fact>
      <Fact label="How they asked">{lead.quote_path_label}</Fact>
      <Fact label="Received">
        {lead.first_contact_at && formatETDateTime(lead.first_contact_at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
      </Fact>
      <Fact label="Builder warranty">{warrantyText(lead)}</Fact>
      <Fact label="Monthly value">
        {lead.monthly_value && Number(lead.monthly_value).toLocaleString("en-US", { style: "currency", currency: "USD" })}
      </Fact>
    </div>
  );
}

// The row names the source. This adds which page, campaign or town it was, and why we think so when we are not sure.
function LeadSourceDetail({ evidence }) {
  if (!evidence) return null;
  const town = profileTown(evidence);
  return (
    <>
      <Fact label={town ? "Town" : "Source"}>{town || evidence.detail}</Fact>
      {evidence.strength !== "proven" && evidence.basis && <p className="m-0">{evidence.basis}</p>}
      {evidence.said && <Fact label={`${evidence.said.who === "caller" ? "Caller" : "Customer"} said`}>{evidence.said.answer}</Fact>}
    </>
  );
}

export default function LeadDetails({ lead, saveHeardAbout, read, onWarranty }) {
  return (
    <section className="space-y-4 text-ui-body text-ink-secondary">
      <LeadPlaces lead={lead} extracted={parseLeadExtractedData(lead.extracted_data)} />
      <div className="space-y-2">
        <h4 className="m-0 text-zinc-900 text-ui-body">Details</h4>
        <LeadRequest lead={lead} />
        <div>
          <LeadSourceDetail evidence={lead.source_evidence} />
          <LeadHeardAbout key={`heard-${lead.id}`} lead={lead} save={saveHeardAbout} />
          <LeadVisitDisclosure key={lead.id} id={lead.id} read={read} />
        </div>
        {/* Quiet, like Delete lead: the only place a lead's warranty is set or changed. */}
        <Button variant="ghost" className="-ml-4" onClick={onWarranty}>Warranty</Button>
      </div>
    </section>
  );
}
