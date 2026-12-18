// Live General Pest V2 report story order (owner 2026-12-18 "do your picks"):
// 1. Greeting header
// 2. Protected + What we found & did (PestReportV2Section)
// 3. Rate today's visit (second, right after the visit summary)
// 4. Products Applied + Re-entry + Visit Timeline + Field Photos + Context
// 5. A note from your technician + From the Waves blog
// 6. Your upcoming visits + Cross-sell + Referral + Highlights
//
// Keeps PDF/static renders and non-pest service lines untouched.
import React from 'react';
import CustomerReportHeader from '../CustomerReportHeader';

const MOVE_STOP = new Set(['with', 'from', 'your', 'that', 'this', 'near', 'around', 'keep', 'next', 'before', 'after', 'into', 'over', 'some', 'more', 'very']);

export function techNoteCoversPrimaryMove(data, mode) {
  const tips = mode === 'live' && Array.isArray(data?.techNote?.tips) ? data.techNote.tips.filter((t) => t?.copy) : [];
  const words = [...new Set(String(data?.pestReportV2?.primaryMove?.title || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter((w) => w.length >= 4 && !MOVE_STOP.has(w)))];
  if (!tips.length || !words.length) return false;
  const hay = tips.map((t) => `${t.label || ''} ${t.copy || ''}`).join(' ').toLowerCase();
  return words.filter((w) => hay.includes(w)).length >= Math.ceil(words.length / 2);
}

export function PestLeadHeaderCard({ data, firstName, serviceLabel, rawHeading, serviceDateTime, technician, nextAppointmentLabel = null }) {
  const headlineLabel = String(serviceLabel || '').replace(/\s+service$/i, '').trim();
  const headline = headlineLabel ? String(rawHeading || '').replace(/^your service\b/, `your ${headlineLabel} service`) : String(rawHeading || '');
  const showNext = nextAppointmentLabel && !(data?.upcomingVisitsCard?.visits?.length > 0);
  const metaParts = [serviceDateTime, technician ? `Technician: ${technician}` : null, showNext ? `Next service: ${nextAppointmentLabel}` : null].filter(Boolean);
  return (
    <section className="service-report-hero" id="service-status">
      <CustomerReportHeader
        className="service-report-hero-copy"
        eyebrow={`Service report${serviceLabel ? ` \u00B7 ${serviceLabel}` : ''}`}
        title={`Hi ${firstName}, ${headline}`}
        customerName={data.customerName}
        customerEmail={data.customerEmail}
        customerPhone={data.customerPhone}
        address={data.serviceAddress}
        hideContact={false}
      />
      {metaParts.length > 0 && <p className="sr-meta" style={{ margin: '6px 0 0' }}>{metaParts.join(' · ')}</p>}
    </section>
  );
}

export function pestLeadOrderActive(data, mode, lawnLayoutOn) {
  return Boolean(
    data?.pestReportV2
    && mode === 'live'
    && !lawnLayoutOn
    && !data.termiteReportV2
    && !data.cockroachReportV2
    && !data.typedReport
    && !(Array.isArray(data.companionReports) && data.companionReports.length > 0),
  );
}

export function PestLeadBody({ slots }) {
  return (
    <>
      {slots.status}
      {slots.reservice}
      {slots.plan}
      {slots.pestV2}
      {slots.customerConcern}
      {slots.review}
      {slots.products}
      {slots.reentry}
      {slots.timeline}
      {slots.recap}
      {slots.photos}
      {slots.markedPhotos}
      {slots.relevance}
      {slots.recommendations}
      {slots.techNote}
      {slots.blog}
      {slots.upcoming}
      {slots.nearYou}
      {slots.crossSell}
      {slots.referral}
      {slots.stationMap}
      {slots.highlights}
    </>
  );
}

export function PestLeadSwitch({ active, layout, children }) {
  return active ? layout : children;
}
