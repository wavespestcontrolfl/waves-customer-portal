import { useEffect, useRef, useState, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { COLORS, FONTS } from '../theme-brand';
import { estimateInnerBox } from '../components/estimate/cardStyles';
import { CustomerColumn, PublicStateCard } from '../components/brand';
import CustomerReportHeader from '../components/report/CustomerReportHeader';
import PestReportCards from '../components/report/PestReportCards';
import { SectionCard, SectionTitle, TEXT, BODY } from '../components/report/photoReportCard';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import GuaranteeStrip from '../components/estimate/GuaranteeStrip';
import QuestionsEscapeHatch from '../components/estimate/QuestionsEscapeHatch';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const WAVES_PHONE_DISPLAY = '(941) 297-5749';
const WAVES_PHONE_TEL = '+19412975749';
const BOOK_URL = 'https://wavespestcontrol.com/book?source=pest-report';

// Warm-brand tokens — mirror LawnReportViewPage (customer surface, not admin).
// Estimate grammar (owner 2026-09-03: the estimate is the template for every
// customer-facing React page) — cards, inner boxes, eyebrow and body grey come
// from the estimate's own tokens; only the page wash stays local.
const BG = '#FAF8F3';

function Page({ children, template = false }) {
  return (
    <div className={`pest-report-page${template ? ' customer-report-template' : ''}`} style={{ flex: 1, background: BG, fontFamily: FONTS.body, color: BODY, display: 'flex', flexDirection: 'column' }}>
      {/* Liquid glass — same scoped reset as the lawn report so the non-glass
          render stays pixel-identical and printing yields the paper document. */}
      <style>{`
        html[data-glass-theme] .pest-report-page { background: transparent !important; }
        html[data-glass-theme] .pest-report-page [data-glass] { position: relative; }
        @media print {
          html[data-glass-theme] .pest-report-page { background: #fff !important; }
          html[data-glass-theme] .pest-report-page [data-glass],
          html[data-glass-theme] .pest-report-page [data-glass-accent] {
            background: #fff !important;
            border-color: #d4d4d4 !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
          }
          html[data-glass-theme] .glass-scene-orbs,
          html[data-glass-theme] .glass-scene-grain { display: none !important; }
        }
      `}</style>
      {/* div, not <main> — WavesShell supplies the main landmark. */}
      <CustomerColumn>{children}</CustomerColumn>
    </div>
  );
}

// Two-decimal money (owner 2026-07-11: every price shows cents).
const fmtCents = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function PricingCard({ pricing }) {
  const tiers = Array.isArray(pricing?.tiers) ? pricing.tiers : [];
  if (!tiers.length) return null;
  return (
    <SectionCard>
      <SectionTitle>{pricing.service_label || 'Your plan'}</SectionTitle>
      <div style={{ display: 'grid', gap: 10 }}>
        {tiers.map((tier, i) => (
          <div key={`${tier.label}-${i}`} className="report-template-price" style={estimateInnerBox({ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '12px 14px', ...(tier.recommended ? { border: `1px solid ${COLORS.glassNavy}` } : {}) })}>
            <div>
              <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, color: TEXT }}>
                {/* "Recommended", not "Most popular": the pest-identifier
                    snapshot hardcodes recommended on its (often only) tier —
                    a popularity claim would be fabricated (codex P2 #2824).
                    No label at all when there's nothing to compare against. */}
                {tier.label}{tier.recommended && tiers.length > 1 ? ' · Recommended' : ''}
              </div>
              {/* One-time packages count TOTAL visits (flea = 2-visit package),
                  not a recurring per-year cadence. Recurring cadence says
                  "applications per year" — owner rule, and it matches the
                  lawn funnel's wording. */}
              {tier.visits ? (
                <div style={{ fontSize: 14, color: BODY }}>
                  {tier.one_time != null ? `${tier.visits}-visit treatment` : `${tier.visits} applications per year`}
                </div>
              ) : null}
            </div>
            <div style={{ textAlign: 'right' }}>
              {/* Recurring tiers price PER APPLICATION (owner 2026-07-11:
                  never /mo where a per-application price is derivable, no
                  per-year totals, always two decimals). annual ÷ visits is
                  the per-application figure; /mo only survives as the
                  fallback when the tier has no visit count. */}
              {tier.monthly != null && tier.one_time == null ? (
                <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 18, color: TEXT }}>
                  {tierPerApplication(tier) != null
                    ? <>${fmtCents(tierPerApplication(tier))}<span style={{ fontSize: 14, fontWeight: 600, color: BODY }}> / application</span></>
                    : <span style={{ fontSize: 14, fontWeight: 600, color: BODY }}>Priced per application</span>}
                </div>
              ) : null}
              {tier.one_time != null ? (
                <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 18, color: TEXT }}>
                  ${fmtCents(tier.one_time)}<span style={{ fontSize: 14, fontWeight: 600, color: BODY }}> one-time</span>
                </div>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      {pricing.basis_note ? (
        <p style={{ margin: '12px 0 0', color: BODY, fontSize: 14, lineHeight: 1.5 }}>{pricing.basis_note}</p>
      ) : null}
    </SectionCard>
  );
}


// Per-application figure for a stored pricing tier ("per month" audit
// 2026-08-01 + codex #3128 r1): explicit visit count first, then the
// snapshot's own sanitized per_visit amount, then a cadence stated in the
// tier label (legacy snapshots like "Quarterly Pest Control" carry monthly 39
// / annual 468 and nothing else). Returns null only when no trustworthy
// per-application figure exists — those tiers name the billing unit with no
// dollar figure rather than reviving the flat-monthly framing.
function tierPerApplication(tier = {}) {
  const annual = Number(tier.annual ?? (Number(tier.monthly) > 0 ? Number(tier.monthly) * 12 : 0));
  const visits = Number(tier.visits);
  if (visits > 0 && annual > 0) return annual / visits;
  const perVisit = Number(tier.per_visit);
  if (perVisit > 0) return perVisit;
  const label = String(tier.label || '');
  const labelVisits = /bi-?monthly|every 2 months/i.test(label) ? 6
    : /every 6 weeks/i.test(label) ? 9
    : /quarterly/i.test(label) ? 4
    : /monthly/i.test(label) ? 12
    : null;
  if (labelVisits && annual > 0) return annual / labelVisits;
  return null;
}

export default function PestReportViewPage() {
  const { token } = useParams();
  const reqSeqRef = useRef(0);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);

  useGlassSurface(true);
  useNoIndexMeta();
  usePageTitle('Pest Report | Waves Pest Control');

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    // Token changes reuse this mounted component (React Router param nav) —
    // stale report/error state from the previous token must not leak.
    setReport(null);
    setNotFound(false);
    setLoadError(false);
    try {
      const res = await fetch(`${API_BASE}/public/pest-identifier/${encodeURIComponent(token || '')}`);
      if (seq !== reqSeqRef.current) return;
      if (res.status === 404 || res.status === 410) { setNotFound(true); setLoading(false); return; }
      if (!res.ok) throw new Error(`pest report fetch failed: ${res.status}`);
      const body = await res.json();
      if (seq !== reqSeqRef.current) return;
      setReport(body.report || null);
    } catch {
      if (seq === reqSeqRef.current) setLoadError(true);
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    load();
    return () => { reqSeqRef.current += 1; };
  }, [load]);

  if (loading) {
    return (
      <Page>
        <SectionCard style={{ height: 120 }} />
        <SectionCard style={{ height: 220 }} />
      </Page>
    );
  }
  if (loadError) {
    return (
      <Page>
        <PublicStateCard state="error" title="We couldn&rsquo;t load that pest report" onRetry={load}>
          This looks temporary. Your link is still valid&mdash;check your connection and try again.
        </PublicStateCard>
      </Page>
    );
  }
  if (notFound || !report) {
    return (
      <Page>
        <PublicStateCard state="not-found" title="This pest report isn&apos;t available" contact="call" style={{ marginTop: 40 }}>
          The link may have expired or is no longer active. Give us a call and we&apos;ll take a fresh look at what you&apos;re seeing.
        </PublicStateCard>
      </Page>
    );
  }

  const greeting = report.first_name ? `${report.first_name}, here` : 'Here';
  const recommendation = report.recommendation;
  const title = `${greeting}'s what we identified`;

  return (
    <Page template>
      <CustomerReportHeader eyebrow="Your pest report" title={title} customerName={report.first_name} address={report.city} />
      <PestReportCards report={report} />

      {/* Pricing (server-computed at unlock; present only for priceable lines) */}
      {!report.not_a_pest ? <PricingCard pricing={report.pricing} /> : null}

      {/* CTA */}
      {!report.not_a_pest ? (
        <SectionCard>
          <SectionTitle>Ready when you are</SectionTitle>
          <p style={{ margin: '0 0 14px', color: BODY, fontSize: 16, lineHeight: 1.55 }}>
            {recommendation?.inspection_required
              ? 'Book your free inspection online in about a minute, or call and a real person will help you right away.'
              : 'Book online in about a minute, or call and a real person will help you right away.'}
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <a data-glass-accent="" data-glass-size="primary" href={BOOK_URL} style={{ flex: '1 1 200px', textAlign: 'center', padding: '14px 18px', borderRadius: 10, background: COLORS.yellow, color: TEXT, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, textDecoration: 'none' }}>
              Book now
            </a>
            <a href={`tel:${WAVES_PHONE_TEL}`} style={{ flex: '1 1 200px', textAlign: 'center', padding: '14px 18px', borderRadius: 10, background: COLORS.glassNavy, color: COLORS.white, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, textDecoration: 'none' }}>
              Call {WAVES_PHONE_DISPLAY}
            </a>
          </div>
        </SectionCard>
      ) : (
        <SectionCard>
          <SectionTitle>Seeing something else?</SectionTitle>
          <p style={{ margin: '0 0 14px', color: BODY, fontSize: 16, lineHeight: 1.55 }}>
            If different bugs show up — or this one keeps coming back in numbers — we&apos;re happy to take a look.
          </p>
          <a href={`tel:${WAVES_PHONE_TEL}`} style={{ display: 'inline-block', padding: '12px 18px', borderRadius: 10, background: COLORS.glassNavy, color: COLORS.white, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, textDecoration: 'none' }}>
            Call {WAVES_PHONE_DISPLAY}
          </a>
        </SectionCard>
      )}

      <GuaranteeStrip />
      <QuestionsEscapeHatch context="pest_report" />
    </Page>
  );
}
