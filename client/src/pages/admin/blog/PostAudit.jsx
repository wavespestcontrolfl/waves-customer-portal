// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { ActionFeedback, Badge, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

const PRIORITIES = {
  critical: { label: "Critical", tone: "alert" },
  high: { label: "High", tone: "warn" },
};
const MEDIUM = { label: "Medium", tone: "neutral" };
const LOW_TOPIC_POSTS = 5;

function Section({ title, children }) {
  return (
    <Card>
      <CardHeader><CardTitle>{title}</CardTitle></CardHeader>
      <CardBody className="grid gap-4">{children}</CardBody>
    </Card>
  );
}

function Recommendation({ priority, title, action }) {
  const { label, tone } = PRIORITIES[priority] || MEDIUM;
  return (
    <li className="grid gap-1">
      <Badge tone={tone}>{label}</Badge>
      <span className="text-16 font-medium text-ink-primary">{title}</span>
      <span className="text-14 text-ink-secondary">{action}</span>
    </li>
  );
}

// `flagOf` names what is off about a count: { label, tone }, or nothing.
function PostCounts({ counts = {}, flagOf }) {
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...rows.map(([, count]) => count));
  return (
    <ul className="m-0 grid list-none gap-3 p-0">
      {rows.map(([name, count]) => {
        const flag = flagOf(name, count);
        return (
          <li key={name} className="grid gap-1 text-14">
            <span className="flex items-center gap-3">
              <span className="min-w-0 flex-1 text-ink-primary">{name}</span>
              <span className="u-nums font-medium text-ink-primary">{count}</span>
              {flag && <Badge tone={flag.tone}>{flag.label}</Badge>}
            </span>
            <progress className="h-2 w-full accent-[var(--waves-ocean)]" value={count} max={max} aria-label={`${name} posts`} />
          </li>
        );
      })}
    </ul>
  );
}

function DuplicatePair({ post1, post2, matchType }) {
  return (
    <li className="grid gap-1 text-14 text-ink-secondary">
      {[post1, post2].map((post, index) => (
        <span key={index}><span className="text-ink-primary">{post.title}</span> ({post.status})</span>
      ))}
      <span>Same {matchType}</span>
    </li>
  );
}

function AuditFindings({ audit }) {
  const topics = audit.topicDistribution || {};
  const cities = audit.cityDistribution || {};
  const recommendations = audit.recommendations || [];
  const gaps = topics.gaps || [];
  const duplicates = audit.duplicates || [];
  const topPosts = audit.topPerformers || [];
  const topicFlag = (_topic, count) => count < LOW_TOPIC_POSTS && { label: "Low", tone: "warn" };
  const cityFlag = (city, count) => {
    if (cities.overrepresented?.some((entry) => entry.city === city)) return { label: "Overweight", tone: "warn" };
    return count === 0 && { label: "Low", tone: "alert" };
  };
  return (
    <>
      <Section title="Content health">
        <p className="u-nums m-0 text-14 text-ink-secondary">
          {audit.total} posts: {audit.published} published, {audit.drafts} drafts, {audit.queued} queued, {audit.ideas} ideas
        </p>
        {recommendations.length > 0 && (
          <ul className="m-0 grid list-none gap-4 p-0">
            {recommendations.map((item, index) => <Recommendation key={index} {...item} />)}
          </ul>
        )}
      </Section>
      <Section title="Topics">
        <PostCounts counts={topics.counts} flagOf={topicFlag} />
        {gaps.length > 0 && (
          <div className="grid gap-1 text-14 text-ink-primary">
            <span className="ui-label">Gaps</span>
            {gaps.map((gap) => <span key={gap}>{gap}</span>)}
          </div>
        )}
      </Section>
      <Section title="Cities"><PostCounts counts={cities.counts} flagOf={cityFlag} /></Section>
      {duplicates.length > 0 && (
        <Section title={`Duplicates (${duplicates.length})`}>
          <ul className="m-0 grid list-none gap-4 p-0">
            {duplicates.map((pair, index) => <DuplicatePair key={index} {...pair} />)}
          </ul>
        </Section>
      )}
      {topPosts.length > 0 && (
        <Section title="Top performers">
          <ul className="m-0 grid list-none gap-3 p-0 text-14">
            {topPosts.map((post, index) => (
              <li key={index} className="flex gap-3">
                <span className="min-w-0 flex-1 text-ink-primary">{post.title}</span>
                <span className="u-nums shrink-0 text-ink-secondary">{post.score} of 100</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

export default function PostAudit() {
  const [{ audit, failed }, setResult] = useState({});
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setResult({});
    adminFetch("/admin/content/blog/audit")
      .then((data) => active && setResult({ audit: data.audit, failed: !data.audit }))
      .catch(() => active && setResult({ failed: true }));
    return () => {
      active = false;
    };
  }, [attempt]);

  if (!audit && !failed) return <p role="status" className="m-0 py-8 text-center text-14 text-ink-secondary">Running blog audit...</p>;
  return (
    <UiSurface className="grid gap-4">
      {failed
        ? <ActionFeedback error onRetry={() => setAttempt((value) => value + 1)}>Couldn&apos;t load the audit.</ActionFeedback>
        : <AuditFindings audit={audit} />}
    </UiSurface>
  );
}
