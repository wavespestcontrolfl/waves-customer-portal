import { CUSTOMER_SURFACE } from '../../theme-customer';
import useIsMobile from '../../hooks/useIsMobile';
import { formatETDate } from '../../lib/timezone';

// The eyebrow line ("Your estimate · <quoted services>") carries the service
// specifics, so the headline never invites a choice there is not (owner 2026-07-03).
export const UNIVERSAL_HEADLINE = 'Hello {first}, your estimate is ready!';

// A terminal page must not promise "your plan is ready!" above a call-us, booked or
// declined card (estimate audit 2026-07-07). A null eyebrow falls back to "Your estimate · {service}".
export const TERMINAL_HERO = {
  accepted: { h1: 'Hello {first}, your plan is booked!', eyebrow: 'Your Waves plan' },
  quote_required: { h1: 'Hello {first}, your custom quote is in the works.', eyebrow: 'Your custom quote' },
  proposal: { h1: 'Hello {first}, your formal proposal is ready.', eyebrow: 'Your commercial proposal' },
  declined: { h1: "Hello {first}, here's your Waves estimate.", eyebrow: null },
  expired: { h1: "Hello {first}, here's your Waves estimate.", eyebrow: null },
};

export const KICKER_STYLE = {
  fontSize: 14, color: CUSTOMER_SURFACE.muted, letterSpacing: '0.12em', textTransform: 'uppercase', fontWeight: 700,
};

const PHONE_LAYOUT = { wrap: '0 0 10px', eyebrowMb: 4, h1Size: 'clamp(26px, 7vw, 34px)', subMargin: '8px 0 0', contactMt: 8, contactGap: 1, contactSize: 14, metaMt: 6, metaLh: 1.35 };
const DESKTOP_LAYOUT = { wrap: '8px 0 20px', eyebrowMb: 8, h1Size: 'clamp(34px, 5vw, 48px)', subMargin: '14px 0 0', contactMt: 12, contactGap: 2, contactSize: 16, metaMt: 10, metaLh: 1.5 };

// Ten-digit US numbers read (xxx) xxx-xxxx; anything else prints as stored.
function formatCustomerPhone(phone) {
  const raw = String(phone || '').replace(/\D/g, '');
  const digits = raw.length === 11 && raw.startsWith('1') ? raw.slice(1) : raw;
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  return String(phone || '').trim();
}

function contactLines({ customerName, address, customerPhone, customerEmail }, phone) {
  const clean = (v) => String(v || '').trim();
  const [name, place, email] = [customerName, address, customerEmail].map(clean);
  const number = formatCustomerPhone(customerPhone);
  if (!phone) return [name, email, number, place].filter(Boolean);
  return [name, place, [number, email].filter(Boolean).join(' · ')].filter(Boolean);
}

function longDate(value) {
  const d = value ? new Date(value) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return formatETDate(d, { month: 'long', day: 'numeric', year: 'numeric' });
}

function HeroContact({ contact, phone, layout }) {
  const lines = contactLines(contact, phone);
  const meta = [
    ['Estimate #', contact.slug],
    ['Estimate issued', longDate(contact.createdAt)],
    ['Estimate expiration', longDate(contact.expiresAt)],
  ].filter(([, value]) => value);
  return (
    <>
      {lines.length ? (
        <div style={{ marginTop: layout.contactMt, display: 'grid', gap: layout.contactGap }}>
          {lines.map((line) => (
            <div key={line} data-gt="" style={{ fontSize: layout.contactSize, fontWeight: 600, color: CUSTOMER_SURFACE.text, lineHeight: 1.35 }}>{line}</div>
          ))}
        </div>
      ) : null}
      {meta.length ? (
        <div style={{ marginTop: layout.metaMt, fontSize: 14, lineHeight: layout.metaLh }}>
          {meta.map(([label, value]) => (
            <strong key={label} data-gt="" style={{ display: 'block', color: CUSTOMER_SURFACE.text, fontWeight: 600 }}>{label}: {value}</strong>
          ))}
        </div>
      ) : null}
    </>
  );
}

// `contact` holds the estimate's name, address, phone, email, number and dates.
export default function EstimateHero({ customerFirstName, contact, serviceLabel, headline, eyebrow, subline }) {
  const phone = useIsMobile(560);
  const layout = phone ? PHONE_LAYOUT : DESKTOP_LAYOUT;
  return (
    <div style={{ padding: layout.wrap }}>
      <div style={{ ...KICKER_STYLE, marginBottom: layout.eyebrowMb }}>
        {/* The glass eyebrow carries the plan framing itself, so it drops the "· {service}" suffix. */}
        {eyebrow || `Your estimate${serviceLabel ? ` · ${serviceLabel}` : ''}`}
      </div>
      <h1 style={{
        fontSize: layout.h1Size,
        fontWeight: 500,
        letterSpacing: '-0.01em',
        lineHeight: 1.1,
        color: CUSTOMER_SURFACE.text,
        margin: 0,
      }}>
        {String(headline || UNIVERSAL_HEADLINE).replace('{first}', customerFirstName || 'there')}
      </h1>
      {subline ? (
        <p style={{ margin: layout.subMargin, fontSize: 16, color: CUSTOMER_SURFACE.body, lineHeight: 1.45, maxWidth: '62ch' }}>
          {subline}
        </p>
      ) : null}
      {contact ? <HeroContact contact={contact} phone={phone} layout={layout} /> : null}
    </div>
  );
}

// Loading stand-in for the subline, contact lines and dates, so the page does not
// jump when /data lands (CLS 0.259, estimate audit 2026-07-07).
export function HeroTailSkeleton() {
  const bar = { background: CUSTOMER_SURFACE.chrome, borderRadius: 6 };
  return (
    <div aria-hidden="true" style={{ padding: '0 0 24px' }}>
      <div style={{ ...bar, height: 16, width: '90%', maxWidth: 480 }} />
      <div style={{ ...bar, height: 16, width: '72%', maxWidth: 400, marginTop: 8 }} />
      <div style={{ marginTop: 16, display: 'grid', gap: 8 }}>
        {[120, 180, 140, 220].map((w) => <div key={w} style={{ ...bar, height: 14, width: w }} />)}
      </div>
      <div style={{ ...bar, height: 15, width: 260, maxWidth: '85%', marginTop: 12 }} />
    </div>
  );
}
