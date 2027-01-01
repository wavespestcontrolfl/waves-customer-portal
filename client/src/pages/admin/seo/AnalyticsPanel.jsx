// admin-ui-standard: v1
// Analytics: what the Google Business Profiles and the website brought in.
import { ActionFeedback, Badge, Button, Table, TBody, TD, TH, THead, TR, cn } from "../../../components/ui";
import { count, dollars } from "../../../lib/chartHeadlines";
import { VisitsExhibit } from "./SeoExhibits";
import { SeoPaged } from "./SeoLongList";
import { CELL, SeoNothing, SeoPanel, SeoRows, SeoTiles, facts, some } from "./SeoParts";

const ALERT = "text-alert-fg";
// The parts the server reads one by one (local-performance.js, data-manager.js) and may warn about.
const PART = {
  gbp_performance_daily: "Google profile numbers",
  ga4_utm: "Visits from Google profiles",
  crm_attribution: "Leads from Google profiles",
  qualified_lead: "Qualified leads for Google Ads",
  completed_job_revenue: "Completed jobs for Google Ads",
};
const warningsOf = (part) => (Array.isArray(part?.warnings) ? part.warnings : []);
const percent = (v) => `${(Number(v) * 100).toFixed(1)}%`;

// Every part that did not load, one line for each reason.
export function notLoaded({ overview, traffic, pages, localPerformance, dataManager }) {
  const parts = [
    ["Website visitors", overview?.error],
    ["Traffic sources", traffic?.error],
    ["Landing pages", pages?.error],
    ["Google profiles", localPerformance?.error],
    ["Google Ads uploads", dataManager?.error],
    ...[...warningsOf(localPerformance), ...warningsOf(dataManager)].map((w) => [PART[w?.source] || w?.source || "Some numbers", w?.message || "Request failed"]),
  ];
  const byReason = new Map();
  for (const [name, reason] of parts) if (reason) byReason.set(reason, [...(byReason.get(reason) || []), name]);
  return [...byReason].map(([reason, names]) => `${names.join(", ")} could not be loaded: ${reason}`);
}

function Problems({ data, onRetry }) {
  const lines = notLoaded(data);
  return (
    <>
      {data.overview?.configured === false && <ActionFeedback error>Google Analytics is not connected.</ActionFeedback>}
      {lines.length > 0 && <ActionFeedback error onRetry={onRetry}>{lines.map((line) => <span key={line} className="block [overflow-wrap:anywhere]">{line}</span>)}</ActionFeedback>}
    </>
  );
}

// Which of the three reads behind the profile numbers answered. The server sends a failed one as zeros.
function profileReads({ overview, localPerformance }) {
  const failed = new Set(warningsOf(localPerformance).map((w) => w?.source));
  return {
    google: !failed.has("gbp_performance_daily"),
    visits: !failed.has("ga4_utm") && overview?.configured !== false,
    leads: !failed.has("crm_attribution"),
  };
}

function ProfileTiles({ blended, reads }) {
  const { gbp = {}, ga4Website: site = {}, crm = {} } = blended;
  return (
    <SeoTiles tiles={[
      reads.google && gbp.interactions > 0 && { label: "Google profile actions", value: gbp.interactions, sub: facts(some(gbp.calls, "call"), some(gbp.directionRequests, "direction")) },
      reads.google && gbp.websiteClicks > 0 && { label: "Google profile clicks", value: gbp.websiteClicks },
      reads.visits && site.sessions > 0 && { label: "Visits from profiles", value: site.sessions, sub: some(site.conversions, "key event") },
      reads.leads && (crm.leads > 0 || crm.acceptedEstimateRevenue > 0) && { label: "Revenue from profiles", value: dollars(crm.acceptedEstimateRevenue), sub: facts(some(crm.leads, "lead"), some(crm.bookedJobs, "booked", "booked")) },
    ]} />
  );
}

const PROFILE = [
  ["Clicks", "google", (p) => p.gbp?.websiteClicks],
  ["Visits", "visits", (p) => p.ga4?.sessions],
  ["Leads", "leads", (p) => p.crm?.leads],
  ["Booked", "leads", (p) => p.crm?.bookedJobs],
  ["Revenue", "leads", (p) => p.crm?.acceptedEstimateRevenue, dollars],
  ["Ready for Ads", "leads", (p) => p.crm?.dataManagerEligible],
];

// A zero is a blank, and a profile with nothing in the period is left out.
function Profiles({ profiles, ready, reads }) {
  const columns = PROFILE.filter(([, read]) => reads[read]);
  const shown = profiles.filter((p) => columns.some(([, , value]) => value(p) > 0));
  if (shown.length === 0) return null;
  return (
    <SeoPanel title="Google profiles">
      {reads.leads && ready?.leads > 0 && <div className="mb-2 text-14 text-ink-secondary">{count(ready.eligible)} of {some(ready.leads, "lead")} ready for Google Ads</div>}
      <Table layout="records" aria-label="Google profiles">
        <THead>
          <TR>
            <TH>Profile</TH>
            {columns.map(([label]) => <TH key={label} align="right">{label}</TH>)}
          </TR>
        </THead>
        <TBody>
          {shown.map((p) => (
            <TR key={p.id}>
              <TD className="font-medium">
                {p.trackingUrl ? <a href={p.trackingUrl} target="_blank" rel="noopener noreferrer" className="text-zinc-900">{p.name}</a> : p.name}
              </TD>
              {columns.map(([label, , value, words = count]) => (
                <TD key={label} data-label={label} align="right" className={`u-nums ${CELL}`}>{value(p) > 0 ? words(value(p)) : null}</TD>
              ))}
            </TR>
          ))}
        </TBody>
      </Table>
    </SeoPanel>
  );
}

const UPLOADS = [["qualified_lead", "Qualified leads"], ["completed_job_revenue", "Completed revenue"]];

function UploadRow({ name, config, live, testing, locked, onTest }) {
  const counts = config.candidates || {};
  const ready = config.configured;
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3">
          <span className="font-medium text-zinc-900">{name}</span>
          <Badge tone={ready ? "accent" : "neutral"}>{ready ? (live ? "Ready to send" : "Test only") : "Needs setup"}</Badge>
        </div>
        <div className="text-ink-secondary empty:hidden">
          {facts(some(counts.eligible, "ready", "ready"), some(counts.alreadySent, "sent", "sent"), some(counts.missingMatchKeys, "can't be matched", "can't be matched"))}
        </div>
      </div>
      <Button variant="row" aria-label={`Test ${name.toLowerCase()}`} onClick={onTest} disabled={locked || !ready}>{testing ? "Testing…" : "Test"}</Button>
    </li>
  );
}

function resultWords({ conversionType, synced, sent, error }) {
  const name = Object.fromEntries(UPLOADS)[conversionType] || "Upload";
  if (!synced) return `${name}: ${error || "Test failed"}`;
  return sent > 0 ? `${name}: ${some(sent, "event")} passed the test` : `${name}: nothing to test`;
}

// A test asks Google to check the events; it never uploads them.
function AdsUploads({ dataManager, links, upload }) {
  const { conversions = {}, liveUploadsAllowed } = dataManager || {};
  const rows = UPLOADS.filter(([type]) => conversions[type]);
  if (rows.length === 0 && links === 0) return null;
  return (
    <SeoPanel title="Google Ads uploads">
      <SeoRows>
        {rows.map(([type, name]) => (
          <UploadRow key={type} name={name} config={conversions[type]} live={liveUploadsAllowed} testing={upload.busy === type} locked={Boolean(upload.busy)} onTest={() => upload.test(type)} />
        ))}
      </SeoRows>
      {links > 0 && <div className="mt-2 text-14 text-ink-secondary">{some(links, "Google profile link")} tagged</div>}
      {upload.result && <ActionFeedback error={!upload.result.synced} className="mt-2">{resultWords(upload.result)}</ActionFeedback>}
    </SeoPanel>
  );
}

const bounceTone = (rate) => (rate > 0.6 ? ALERT : rate > 0.4 ? "text-warn-fg" : "text-green-700");

// "2 min 5 s"
function lasted(seconds) {
  const s = Math.round(Number(seconds));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

// `charted`: the visits chart above already gives the number of visits.
function VisitorTiles({ totals, charted }) {
  const { sessions, users, newUsers, bounceRate, avgSessionDuration, pageviews } = totals;
  if (sessions === 0) return <SeoNothing>No website visits in this period</SeoNothing>;
  const perVisit = totals.pageviewsPerSession || (sessions ? pageviews / sessions : 0);
  return (
    <SeoTiles tiles={[
      !charted && { label: "Visits", value: sessions },
      { label: "Visitors", value: users },
      { label: "New visitors", value: newUsers },
      bounceRate != null && { label: "Bounce rate", value: percent(bounceRate), tone: bounceTone(bounceRate) },
      avgSessionDuration > 0 && { label: "Average visit", value: lasted(avgSessionDuration) },
      perVisit > 0 && { label: "Pages per visit", value: Number(perVisit).toFixed(1) },
    ]} />
  );
}

function TrafficSources({ sources }) {
  if (sources.length === 0) return null;
  const total = sources.reduce((sum, s) => sum + (parseInt(s.sessions, 10) || 0), 0);
  const share = (s) => (total ? `${(((parseInt(s.sessions, 10) || 0) / total) * 100).toFixed(1)}%` : "");
  return (
    <SeoPanel title="Traffic sources">
      <SeoPaged rows={sources}>{(shown) => (
        <SeoRows>
          {shown.map((s, i) => (
            <li key={`${s.source}-${s.medium}-${i}`} className="flex justify-between gap-4 py-2">
              <span className="min-w-0 text-zinc-900 [overflow-wrap:anywhere]">{s.source || "Unknown"}{s.medium ? ` / ${s.medium}` : ""}</span>
              <span className="shrink-0 text-ink-secondary u-nums">{facts(some(s.sessions, "visit"), share(s))}</span>
            </li>
          ))}
        </SeoRows>
      )}</SeoPaged>
    </SeoPanel>
  );
}

function LandingPages({ pages }) {
  if (pages.length === 0) return null;
  return (
    <SeoPanel title="Top landing pages">
      <SeoRows>
        {pages.slice(0, 20).map((p, i) => (
          <li key={i} className="flex flex-wrap justify-between gap-x-4 py-2">
            <span className="min-w-0 flex-1 basis-64 text-zinc-900 [overflow-wrap:anywhere]">{p.landingPage || p.page || p.pagePath}</span>
            <span className="flex shrink-0 gap-4 text-ink-secondary u-nums">
              <span>{some(p.sessions || p.pageviews, "visit")}</span>
              {p.bounceRate != null && <span className={cn(p.bounceRate > 0.6 && ALERT)}>{percent(p.bounceRate)} bounce</span>}
            </span>
          </li>
        ))}
      </SeoRows>
    </SeoPanel>
  );
}

export default function AnalyticsPanel({ data, days, onRetry, upload }) {
  const { overview, traffic, pages, localPerformance, dataManager, visits } = data;
  const { profiles = [], blended = {}, setup } = localPerformance || {};
  const reads = profileReads(data);
  return (
    <>
      <Problems data={data} onRetry={onRetry} />
      {profiles.length > 0 && (
        <>
          <ProfileTiles blended={blended} reads={reads} />
          <Profiles profiles={profiles} ready={blended.dataManagerReadiness} reads={reads} />
          <AdsUploads dataManager={dataManager} links={setup?.utmWebsiteLinks?.length || 0} upload={upload} />
        </>
      )}
      <VisitsExhibit windows={visits} days={days} onRetry={onRetry} />
      <VisitorTiles totals={overview?.totals || {}} charted={visits?.now != null} />
      <TrafficSources sources={traffic?.data || []} />
      <LandingPages pages={pages?.data || []} />
    </>
  );
}
