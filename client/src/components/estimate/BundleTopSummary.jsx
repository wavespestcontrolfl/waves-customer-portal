import { useLayoutEffect, useState } from 'react';
import { CONTEXT_LINE as MONTHLY_AVERAGE_CONTEXT, monthlyText, planLabel as monthlyAveragePlanLabel } from '@estimate-monthly-average';
import { cadenceText } from '../../lib/estimateMonthlyAverage';
import { fmtMoney, fmtMoneySigned } from '../../lib/money';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { estimateCard } from './cardStyles';
import { W } from './tokens';

function bundleTopModel(monthlyAverage, modelProp, services) {
  const model = modelProp || (monthlyAverage && monthlyAverage.model) || null;
  if (!model || !model.showPlan || !Array.isArray(model.services) || model.services.length < 2) return null;
  if (Array.isArray(services) && services.filter((s) => s && s.isRecurring).length < 2) return null;
  return model;
}

// Top-of-page bundle summary (owner 2026-12-21): for quotes with 2+ recurring
// services, shows each service's per-application price and the combined plan
// average above the first service card. Shares the exact `monthlyAverage.model`
// source as the bottom summary so frequency switches and opt-outs stay in sync.
export default function BundleTopSummary({ monthlyAverage = null, model: modelProp = null, services = null, hasOneTime = false }) {
  const model = bundleTopModel(monthlyAverage, modelProp, services);
  if (!model) return null;
  const row = { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline', fontSize: 15, color: CUSTOMER_SURFACE.text };
  const num = { fontVariantNumeric: 'tabular-nums', textAlign: 'right', whiteSpace: 'nowrap' };
  const sub = { fontSize: 14, color: CUSTOMER_SURFACE.muted, fontWeight: 500 };
  return (
    <section data-bundle-top-summary="" style={estimateCard({ marginBottom: 14 })}>
      <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: CUSTOMER_SURFACE.muted, marginBottom: 8 }}>
        Your plan
      </div>
      <div style={{ display: 'grid', gap: 8 }}>
        {model.services.map((service) => (
          <div key={service.key} style={row}>
            <span>
              {service.label}
              {service.visits > 0 ? <div style={sub}>{cadenceText(service.visits) || `${service.visits} applications/yr`}</div> : null}
            </span>
            <span style={num}>
              <strong>{fmtMoney(service.perApplication)}</strong> per application
            </span>
          </div>
        ))}
        {model.credit ? (
          <div style={row}>
            <span>{model.credit.label}</span>
            <span style={num}>{fmtMoneySigned(-model.credit.monthly)} a month</span>
          </div>
        ) : null}
        <div data-bundle-top-average="" style={{ ...row, fontWeight: 700, paddingTop: 8, borderTop: `1px solid ${W.offWhite}` }}>
          <span>{monthlyAveragePlanLabel(model)}</span>
          <span style={num}>{monthlyText(model.planMonthly)}</span>
        </div>
      </div>
      <div style={{ marginTop: 8, fontSize: 14, color: CUSTOMER_SURFACE.muted, lineHeight: 1.5 }}>
        {MONTHLY_AVERAGE_CONTEXT}
        {hasOneTime ? ' One-time charges are not in the average.' : ''}
      </div>
    </section>
  );
}

export function modeChoiceDepKeyFor(data, ctaPhase, serviceMode) {
  const showOneTime = Boolean(data && data.estimate && data.estimate.showOneTimeOption);
  const hasTiers = Boolean(data && data.offerTiers && data.offerTiers.tiers && data.offerTiers.tiers.length);
  return `${showOneTime}:${hasTiers}:${ctaPhase}:${serviceMode}`;
}

export function hasEstimateModeChoice({ estimate, pricing, tiered, commercialManualScheduleAccept, restartQuote }) {
  if (estimate.isOneTimeOnly || commercialManualScheduleAccept || restartQuote) return false;
  return Boolean(tiered || (estimate.showOneTimeOption && (pricing.anchorOneTimePrice || 0) > 0));
}

// Hides the sticky mobile approve bar whenever the Recurring / One-Time choice
// overlaps the bottom bar zone (104px), so first load or scroll at 390x844 and
// 320px never covers the mode switcher.
export function useStickyBlockedByModeChoice(modeChoiceRef, depKey) {
  const [blocked, setBlocked] = useState(false);
  useLayoutEffect(() => {
    const measure = () => {
      const el = modeChoiceRef.current;
      if (!el) { setBlocked(false); return; }
      const rect = el.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) { setBlocked(false); return; }
      const vh = window.innerHeight || 844;
      setBlocked(rect.bottom > vh - 104 && rect.top < vh);
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [depKey, modeChoiceRef]);
  return blocked;
}
