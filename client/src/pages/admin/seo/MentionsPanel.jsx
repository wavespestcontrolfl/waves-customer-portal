// admin-ui-standard: v1
// Links, Mentions: what AI answers say about Waves, and the pages they cite.
import { SourceLabel, sourceMark } from "../../../components/admin/brandMarks";
import { ActionFeedback, Card, CardBody, CardTitle, Table, TBody, TD, TH, THead, TR } from "../../../components/ui";
import { formatETDateOnly } from "../../../lib/timezone";
import { Metric } from "../agents/Metric";
import { SeoLoad, useSeoPages } from "./SeoLongList";

const LINK = "text-zinc-900 [overflow-wrap:anywhere]";
const shortDay = (day) => formatETDateOnly(day, { month: "short", day: "numeric", year: "numeric" });
const rate = (value) => (typeof value === "number" ? `${value}%` : "Not measured");
const many = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const facts = (...parts) => parts.filter(Boolean).join(" · ");

function Panel({ title, children }) {
  return <Card className="min-w-0"><CardBody><CardTitle>{title}</CardTitle>{children}</CardBody></Card>;
}

const Rows = ({ children }) => <ul className="m-0 mt-2 list-none divide-y divide-x-0 divide-solid divide-zinc-200 p-0 text-14">{children}</ul>;
const PageLink = ({ url, children }) => <a href={url} target="_blank" rel="noopener noreferrer" className={LINK}>{children || url}</a>;

// The day of the newest answer on the page. While scans are off, the numbers stop there.
function Measured({ dash }) {
  const { queriesTracked, platforms = [] } = dash.summary || {};
  if (!queriesTracked) return null;
  const newest = (dash.grid || []).map((row) => String(row.check_date)).sort().pop();
  return (
    <div className="text-14 text-ink-secondary">
      {facts(`${many(queriesTracked, "question")}, ${many(platforms.length, "engine")}`, newest && `last measured ${shortDay(newest)}`)}
    </div>
  );
}

function Benchmark({ benchmark }) {
  if (!benchmark?.observedQuestions) return null;
  return (
    <Panel title="Benchmark">
      <div className="mt-2 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Metric label="Linked" value={rate(benchmark.citationRate)} />
        <Metric label="Mentioned" value={rate(benchmark.mentionRate)} />
        <Metric label="Recommended" value={rate(benchmark.recommendedRate)} />
        <Metric label="Questions measured" value={`${benchmark.observedQuestions} of ${benchmark.questions}`} />
      </div>
    </Panel>
  );
}

function OurPages({ health }) {
  if (!health?.candidates && !health?.checked) return null;
  const { checked, candidates = checked, bad, badUrls = [], lastCheckedOn } = health;
  return (
    <Panel title="Our cited pages">
      <div className="text-14 text-ink-secondary">
        {facts(`${checked} of ${candidates} checked`, bad > 0 && `${bad} broken`, lastCheckedOn && `last checked ${shortDay(lastCheckedOn)}`)}
      </div>
      {badUrls.length > 0 && (
        <Rows>
          {badUrls.map((b) => (
            <li key={b.url} className="py-2">
              <PageLink url={b.url} />
              <div className="text-ink-secondary [overflow-wrap:anywhere]">
                {facts(b.verdict.replace(/_/g, " "), b.finalUrl && b.finalUrl !== b.url && `final: ${b.finalUrl}`, `cited ${b.citationCount}x`, `checked ${shortDay(b.lastCheckedOn)}`)}
              </div>
            </li>
          ))}
        </Rows>
      )}
    </Panel>
  );
}

function citedWhere(p) {
  if (p.currentMisses > 0) return `In ${many(p.currentMisses, "current answer")} without Waves (${p.missEngines.join(", ")})`;
  if (p.tier === 2) return "Cited in current answers that name Waves";
  return p.currentCitations > 0 ? "Cited in current answers, not to a who-to-hire question" : "Cited earlier in the window";
}

// cited-pages.js recheckPlacements verdicts
const PLACEMENT_VERDICT_LABEL = {
  too_early: "too early to tell",
  named_when_cited: "Waves now named where the page is cited",
  page_not_cited_now: "engines no longer cite the page",
  not_named_yet: "not named yet",
};

function Placements({ rows }) {
  if (!rows?.length) return null;
  return (
    <Panel title="Placements live on a cited page">
      <Rows>
        {rows.map((r) => (
          <li key={r.prospectId} className="py-2">
            <div className="text-zinc-900">{facts(r.host, `live since ${shortDay(r.liveOn)}`, PLACEMENT_VERDICT_LABEL[r.verdict] || r.verdict)}</div>
            <div className="text-ink-secondary">
              Waves named in {r.before.named}/{r.before.answers} answers before, {r.after.named}/{r.after.answers} since
              {r.after.citingPage > 0 && ` (${r.after.namedWhenCiting}/${r.after.citingPage} that cite the page)`}
            </div>
          </li>
        ))}
      </Rows>
    </Panel>
  );
}

function PagesToWin({ ranking }) {
  const pages = useSeoPages(ranking?.pages);
  if (pages.shown.length === 0) return null;
  return (
    <Panel title="Cited pages to win">
      <div className="text-14 text-ink-secondary">Since {shortDay(ranking.since)}</div>
      <Rows>
        {pages.shown.map((p) => (
          <li key={p.key} className="py-2">
            <PageLink url={p.url}>{p.rank}. {p.url}</PageLink>
            <div className="text-ink-secondary">
              {facts(citedWhere(p), `cited ${p.citations}x`, `${p.category}${p.subtype ? ` (${p.subtype.replace(/_/g, " ")})` : ""}`)}
            </div>
            <div className="text-ink-secondary">
              {facts(...p.questions.slice(0, 3).map((q) => `${q.id ? `${q.id}: ` : ""}${q.query}`))}
            </div>
          </li>
        ))}
      </Rows>
      <SeoLoad pages={pages} className="mt-3" />
    </Panel>
  );
}

const mostOften = (title, list) => list?.length > 0 && <div>{title}: {list.map((f) => `${f.label} (${f.count})`).join(", ")}</div>;

function EntityFacts({ entity }) {
  if (!entity?.observedQuestions) return null;
  return (
    <Panel title="Facts about Waves">
      <div className="mt-2 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Metric label="Facts right" value={rate(entity.factAccuracy)} />
        <Metric label="Wrong claims" value={rate(entity.wrongClaimRate)} />
        <Metric label="Questions measured" value={`${entity.observedQuestions} of ${entity.questions}`} />
        <Metric label="Answers" value={entity.observed} />
      </div>
      <div className="mt-3 space-y-1 text-14 text-ink-secondary">
        {mostOften("Missing most often", entity.missingMostOften)}
        {mostOften("Wrong most often", entity.wrongMostOften)}
      </div>
    </Panel>
  );
}

// Group rows read "engine · model" (daily rows put the date first); other groups have no logo.
function EngineLabel({ children }) {
  const kind = String(children).split(" · ").find((part) => sourceMark({ kind: part }));
  return <SourceLabel kind={kind}>{children}</SourceLabel>;
}

// `columns` is [heading, (row) => cell]; the first column names the row.
function GroupTable({ label, rows, first = "Group", columns }) {
  const pages = useSeoPages(rows);
  if (pages.shown.length === 0) return null;
  return (
    <Panel title={label}>
      <Table layout="records" aria-label={label} className="mt-2">
        <THead>
          <TR>{[first, ...columns.map(([title]) => title)].map((title) => <TH key={title}>{title}</TH>)}</TR>
        </THead>
        <TBody>
          {pages.shown.map((row) => (
            <TR key={row.key}>
              <TD className="break-words"><EngineLabel>{row.key}</EngineLabel></TD>
              {columns.map(([title, cell]) => <TD key={title} data-label={title}>{cell(row)}</TD>)}
            </TR>
          ))}
        </TBody>
      </Table>
      <SeoLoad pages={pages} className="mt-3" />
    </Panel>
  );
}

const RATES = [
  ["Linked", (row) => rate(row.citationRate)],
  ["Mentioned", (row) => rate(row.mentionRate)],
  ["Answers", (row) => row.measured],
  ["Excluded", (row) => row.total - row.measured],
];
const FACTS = [
  ["Facts right", (row) => rate(row.factAccuracy)],
  ["Wrong claims", (row) => `${row.wrongClaims} of ${row.observed}`],
  ["Answers", (row) => row.observed],
  ["Missing most often", (row) => (row.missingMostOften || []).map((f) => f.label).join(", ") || "None"],
];
const scored = (rows) => (rows || []).filter((row) => row.observed > 0);

function CountList({ title, rows, name }) {
  const pages = useSeoPages(rows);
  if (pages.shown.length === 0) return null;
  return (
    <Panel title={title}>
      <Rows>
        {pages.shown.map((row) => (
          <li key={row.url || row.name} className="flex items-center justify-between gap-3 py-2 text-zinc-900">
            <span className="min-w-0">{name(row)}</span>
            <span className="u-nums">{row.count}</span>
          </li>
        ))}
      </Rows>
      <SeoLoad pages={pages} className="mt-3" />
    </Panel>
  );
}

function answerState(row) {
  if (row.measurement_version !== 2) return "Historical observation";
  if (!row.answer_available) return "No answer";
  if (!row.citations_complete) return "Unresolved source link";
  if (row.waves_cited_urls.length) return "Linked citation";
  return row.waves_mentioned ? "Mention only" : "No Waves mention or citation";
}

function LatestAnswers({ grid }) {
  const answers = useSeoPages(grid);
  if (answers.shown.length === 0) return null;
  return (
    <Panel title="Latest answers">
      <div className="mt-2 divide-y divide-x-0 divide-solid divide-zinc-200">
        {answers.shown.map((m) => (
          <details key={`${m.query}::${m.llm_platform}::${m.model_version}`} className="py-3 text-14 text-zinc-900">
            <summary className="cursor-pointer">
              {m.benchmark_id && `${m.benchmark_id} · `}{m.query}
              <span className="block text-ink-secondary">
                <SourceLabel kind={m.llm_platform}>
                  {facts(answerState(m), m.llm_platform, m.model_version, shortDay(m.check_date))}
                </SourceLabel>
              </span>
            </summary>
            <p className="whitespace-pre-wrap break-words">{m.response_raw || "No answer text returned."}</p>
            {m.waves_cited_urls.map((url) => <p key={url}><PageLink url={url} /></p>)}
            {m.target_cited && <p className="text-ink-secondary">The guide mapped to this benchmark question was linked.</p>}
          </details>
        ))}
      </div>
      <SeoLoad pages={answers} className="mt-3" />
    </Panel>
  );
}

const PAIR = "grid gap-4 empty:hidden md:grid-cols-2 [&>*:only-child]:col-span-full";

// The server sends null for a part it could not read. That is a failed load, not an empty one.
const partFailed = (dash) => dash.citedUrlHealth === null || dash.citedPageRanking === null;
const nothingIn = (dash) => ![dash.grid, dash.byPlatform, dash.trend, dash.citedPageRanking?.pages, dash.citedPageRanking?.placements].some((list) => list?.length > 0);

export default function MentionsPanel({ dash, onRetry }) {
  return (
    <>
      {partFailed(dash) && <ActionFeedback error onRetry={onRetry}>Some cited pages could not be loaded.</ActionFeedback>}
      {nothingIn(dash) && <Card className="p-8 text-center text-ink-secondary">No recent AI answers</Card>}
      <Measured dash={dash} />
      <Benchmark benchmark={dash.benchmark} />
      <OurPages health={dash.citedUrlHealth} />
      <PagesToWin ranking={dash.citedPageRanking} />
      <Placements rows={dash.citedPageRanking?.placements} />
      <GroupTable label="Benchmark by engine and model" rows={dash.benchmark?.byPlatform} columns={RATES} />
      <div className={PAIR}>
        <GroupTable label="Benchmark by question type" rows={dash.benchmark?.byIntent} columns={RATES} />
        <GroupTable label="Benchmark by city" rows={dash.benchmark?.byCity} columns={RATES} />
      </div>
      <EntityFacts entity={dash.entity} />
      <GroupTable label="Facts by engine and model" rows={scored(dash.entity?.byPlatform)} columns={FACTS} />
      <GroupTable label="Facts by question" rows={scored(dash.entity?.byQuestion)} first="Question" columns={FACTS} />
      <div className={PAIR}>
        <CountList title="Linked Waves pages" rows={dash.citedPages} name={(row) => <PageLink url={row.url} />} />
        <CountList title="Competitors mentioned" rows={dash.competitors} name={(row) => row.name} />
      </div>
      <LatestAnswers grid={dash.grid} />
      {/* History last and open: nothing waits behind a closed section. */}
      <GroupTable label="All questions by engine" rows={dash.byPlatform} columns={RATES} />
      <GroupTable label="Daily benchmark by engine and model" rows={dash.trend} columns={RATES} />
    </>
  );
}
