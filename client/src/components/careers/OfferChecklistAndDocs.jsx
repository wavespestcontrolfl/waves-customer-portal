/**
 * Document previews (Technician Terms + Day-1 Vehicle Agreement preview) and
 * the post-signing "Before your first day" checklist for /careers/offer/:token.
 */
import { useState } from 'react';
import { COLORS, FONTS } from '../../theme-brand';
import SafeMarkdown from '../SafeMarkdown';
import { formatLongDate } from './offerFormat';
import { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } from '../../constants/business';

const TEXT = COLORS.glassNavy;
// slate-600, not the caption slate-500: the glass backdrop drops slate-500 under 4.5:1.
const MUTED = '#475569';
const IRS_W4_URL = 'https://www.irs.gov/pub/irs-pdf/fw4.pdf';
const USCIS_I9_URL = 'https://www.uscis.gov/i-9';

const BODY_STYLE = {
  margin: 0,
  fontFamily: FONTS.body,
  fontSize: 16,
  lineHeight: 1.55,
  color: 'var(--text-subtle, #475569)',
};

const LABEL_STYLE = {
  display: 'block',
  margin: '0 0 6px',
  fontFamily: FONTS.ui,
  fontSize: 14,
  fontWeight: 700,
  color: TEXT,
};

const CHECKLIST_LINK_STYLE = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  minHeight: 44,
  color: 'var(--brand, #04395E)',
  fontFamily: FONTS.ui,
  fontSize: 15,
  fontWeight: 700,
  textDecoration: 'underline',
  textDecorationColor: '#F0A500',
  textUnderlineOffset: 3,
};

function ExpandableDocSection({ doc, closedLabel, openLabel, testIdPrefix, note }) {
  const [open, setOpen] = useState(false);
  if (!doc?.markdown || !String(doc.markdown).trim()) return null;
  return (
    <div style={{ borderTop: '1px solid var(--border, #E2E8F0)', padding: '4px 0' }}>
      <button
        type="button"
        className="careers-offer-no-print"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          width: '100%',
          minHeight: 44,
          padding: '8px 0',
          border: 'none',
          background: 'transparent',
          color: 'var(--brand, #04395E)',
          fontFamily: FONTS.ui,
          fontSize: 16,
          fontWeight: 700,
          textAlign: 'left',
          cursor: 'pointer',
        }}
      >
        <span>{open ? openLabel : closedLabel}</span>
        <span aria-hidden="true" style={{ flex: '0 0 auto' }}>{open ? '↑' : '→'}</span>
      </button>
      <div
        data-testid={open ? testIdPrefix : `${testIdPrefix}-collapsed`}
        className="careers-offer-terms-body"
        style={{ display: open ? 'block' : 'none', padding: '4px 0 12px' }}
      >
        {note && (
          <p
            style={{
              ...BODY_STYLE,
              fontSize: 14,
              color: TEXT,
              margin: '4px 0 10px',
              padding: '8px 12px',
              background: '#F8FAFC',
              border: '1px solid var(--border, #E2E8F0)',
              borderRadius: 'var(--radius-sm, 8px)',
            }}
          >
            {note}
          </p>
        )}
        {doc.title && <div style={{ ...LABEL_STYLE, marginTop: 8 }}>{doc.title}</div>}
        <SafeMarkdown markdown={doc.markdown} />
      </div>
    </div>
  );
}

export function TermsSection({ terms }) {
  return (
    <ExpandableDocSection
      doc={terms}
      closedLabel="Read the Technician Terms"
      openLabel="Hide the Technician Terms"
      testIdPrefix="offer-terms"
    />
  );
}

export function VehicleAgreementSection({ vehicleAgreement }) {
  return (
    <ExpandableDocSection
      doc={vehicleAgreement}
      closedLabel="Read the Vehicle Agreement (Day-1 preview)"
      openLabel="Hide the Vehicle Agreement"
      testIdPrefix="offer-vehicle-agreement"
      note="Read-only preview — you fill in your vehicle details and sign this in the Waves app on Day 1."
    />
  );
}

function firstDayChecklistItems(who) {
  return [
    {
      title: 'Pre-hire checks (before your start date)',
      body: `${who} will collect your signed Job Application Part 2 and driving-record authorization, call two former employers and run the Florida criminal record check before your start date. Waves pays all check fees.`,
    },
    {
      title: 'IRS Form W-4 (tax withholding)',
      body: `Print and fill out Form W-4 to bring on Day 1, or fill out a paper copy with ${who} on Day 1.`,
      linkLabel: 'Download official IRS Form W-4 (PDF) ↗',
      linkHref: IRS_W4_URL,
    },
    {
      title: 'Form I-9 (work eligibility)',
      body: 'Review the official USCIS Form I-9 and Lists of Acceptable Documents. Choose which acceptable original document(s) you prefer to bring on Day 1 (required within 3 business days of your start date).',
      linkLabel: 'View official USCIS Form I-9 & acceptable documents ↗',
      linkHref: USCIS_I9_URL,
    },
    {
      title: 'Pay method & SIMPLE IRA (handed to you on Day 1)',
      body: `On Day 1, ${who} will give you the Pay Method Election Form (direct deposit or paper check — your choice; bring a voided check or routing and account numbers if you choose direct deposit) and your Schwab SIMPLE IRA enrollment packet (2% company contribution).`,
    },
    {
      title: 'Waves app login & Day-1 sign-offs',
      body: 'Your Waves Google login turns on on Day 1. You will sign the Employee Handbook, Job Description, Waves Field Safety Rules, HazCom Program, and PPE Assessment inside the Waves app during paid Day-1 orientation, and the Vehicle Agreement when Waves assigns you a truck.',
    },
  ];
}

export function FirstDayChecklist({ data, ownerName }) {
  const startLabel = formatLongDate(data.startDate);
  const items = firstDayChecklistItems(ownerName);
  return (
    <section
      aria-labelledby="offer-first-day-heading"
      data-testid="offer-first-day-checklist"
      style={{ marginTop: 22, paddingTop: 18, borderTop: '1px solid var(--border-strong, #C7D7E2)' }}
    >
      <h2
        id="offer-first-day-heading"
        style={{
          margin: '0 0 8px',
          fontFamily: FONTS.heading,
          fontSize: 20,
          fontWeight: 700,
          color: TEXT,
          lineHeight: 1.25,
        }}
      >
        Before your first day
      </h2>
      <p style={{ ...BODY_STYLE, fontSize: 15, color: MUTED, marginBottom: 12 }}>
        {startLabel
          ? `Here is what to expect before ${startLabel} and on Day 1.`
          : 'Here is what to expect before and on Day 1.'}
      </p>
      <div
        role="note"
        style={{
          padding: '10px 12px',
          marginBottom: 14,
          background: '#FEF9EC',
          border: '1px solid #F0A500',
          borderRadius: 'var(--radius-md, 10px)',
          fontFamily: FONTS.body,
          fontSize: 14,
          lineHeight: 1.5,
          color: TEXT,
        }}
      >
        <strong>Keep your private info off email and text:</strong> Do not email or text your Social Security number or bank account numbers. Bring paper forms with you on Day 1.
      </div>
      <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 12 }}>
        {items.map((item) => (
          <li key={item.title} style={{ fontFamily: FONTS.body, fontSize: 15, lineHeight: 1.55, color: TEXT }}>
            <div style={{ fontFamily: FONTS.ui, fontWeight: 700, color: TEXT }}>{item.title}</div>
            <p style={{ margin: '2px 0 0', color: MUTED }}>{item.body}</p>
            {item.linkHref && (
              <div>
                <a href={item.linkHref} target="_blank" rel="noopener noreferrer" style={CHECKLIST_LINK_STYLE}>
                  {item.linkLabel}
                </a>
                <span className="careers-offer-print-url"> ({item.linkHref})</span>
              </div>
            )}
          </li>
        ))}
      </ol>
      <p style={{ ...BODY_STYLE, fontSize: 14, color: MUTED, marginTop: 14 }}>
        Questions? Call {ownerName} at{' '}
        <a
          href={WAVES_SUPPORT_PHONE_TEL}
          style={{ color: TEXT, fontWeight: 700, whiteSpace: 'nowrap', minHeight: 44, display: 'inline-flex', alignItems: 'center' }}
        >
          {WAVES_SUPPORT_PHONE_DISPLAY}
        </a>
        .
      </p>
    </section>
  );
}
