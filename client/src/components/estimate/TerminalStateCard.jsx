import { quoteRequiredReasonText } from '../../lib/quoteDisplay';
import { estimateCard, estimateInnerBox } from './cardStyles';
import { NextSteps } from '../../pages/estimateDocumentNextSteps';
import { W } from './tokens';

/**
 * Rendered in place of the slider / picker / CTAs when the estimate is
 * in a terminal state (accepted / declined / expired). Polite,
 * actionable — gives the customer a next step (call us, view invoice
 * if applicable) rather than a dead end. An accepted estimate with a
 * booked upcoming visit shows the visit date instead of "we'll follow
 * up" — they booked; we'll see them at the appointment.
 */

const WAVES_PHONE = '(941) 297-5749';
const WAVES_TEL = '+19412975749';

// The one a-as-button "Call Waves" CTA this card repeats in every terminal
// branch — hoisted so the three copies can't drift (doc-style unify).
const callCtaStyle = {
  display: 'inline-block', marginTop: 16, padding: '12px 20px',
  background: W.blueBright, color: W.white, textDecoration: 'none',
  borderRadius: 12, fontWeight: 600, fontSize: 15,
};

const titleStyle = { fontSize: 20, lineHeight: 1.35, fontWeight: 600, color: W.navy, margin: '0 0 8px' };
const bodyStyle = { fontSize: 15, color: W.textBody, lineHeight: 1.5 };

function PhoneLink() {
  return <a href={`tel:${WAVES_TEL}`} style={{ color: W.blue }}>{WAVES_PHONE}</a>;
}

function BookedVisit({ label, serviceType }) {
  return (
    <div style={estimateInnerBox({ marginTop: 16, padding: '16px 16px' })}>
      <div style={{ fontSize: 14, fontWeight: 700, color: W.textCaption, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        Your visit
      </div>
      <div style={{ fontSize: 18, fontWeight: 700, color: W.blueDeeper, marginTop: 4, lineHeight: 1.35 }}>{label}</div>
      {serviceType ? <div style={{ fontSize: 14, color: W.textBody, marginTop: 2 }}>{serviceType}</div> : null}
      <div style={{ fontSize: 14, color: W.green, fontWeight: 700, marginTop: 8 }}>
        See you then — nothing else to do.
      </div>
    </div>
  );
}

function AcceptedCard({ who, address, appointmentLabel, appointmentServiceType }) {
  return (
    <div style={{ ...estimateCard(), borderTop: `4px solid ${W.green}` }}>
      <div style={{ ...titleStyle, fontSize: 24 }}>Thanks, {who} — you're booked.</div>
      <div style={bodyStyle}>Your estimate for {address || 'your property'} is accepted.</div>
      {appointmentLabel ? <BookedVisit label={appointmentLabel} serviceType={appointmentServiceType} /> : null}
      <div style={{ ...bodyStyle, marginTop: appointmentLabel ? 12 : 4 }}>
        {appointmentLabel ? null : 'Our team will follow up with the next steps. '}Questions? Call <PhoneLink />.
      </div>
    </div>
  );
}

// A heading, a line and the call button.
function CallUsCard({ accent, title, children }) {
  return (
    <div style={{ ...estimateCard(), borderTop: `4px solid ${accent}` }}>
      <div style={titleStyle}>{title}</div>
      <div style={bodyStyle}>{children}</div>
      <a href={`tel:${WAVES_TEL}`} style={callCtaStyle}>Call {WAVES_PHONE}</a>
    </div>
  );
}

// A proposal's card is glass UI (owner 2026-10-26): the glass card, a real heading and the gold call
// button, centered. The hero already says the proposal is ready, so this card says what happens next,
// in the SAME wording as the browser PDF (estimateDocumentNextSteps): online signing when the server
// offers it, else account-manager follow-up.
function ProposalNextSteps({ cta }) {
  return (
    <div data-glass="card" data-testid="proposal-next-steps" style={{ ...estimateCard(), borderTop: '4px solid #F97316' }}>
      <h2 style={titleStyle}>What happens next</h2>
      <div style={bodyStyle}>
        <NextSteps cta={{ ...(cta || {}), terminalState: 'quote_required' }} authoredProposal onPage />
      </div>
      <a
        href={`tel:${WAVES_TEL}`}
        data-glass-accent=""
        style={{ ...callCtaStyle, display: 'block', width: 'fit-content', marginLeft: 'auto', marginRight: 'auto' }}
      >
        Call {WAVES_PHONE}
      </a>
    </div>
  );
}

// Holds the account manager settles (a business type to classify, a price range too wide to show).
// No customer inspection is involved, so they never say one is needed.
const ACCOUNT_MANAGER_HOLDS = {
  commercial_risk_type_review: "this is a commercial service plan. Your Waves account manager will confirm the details with you and finalize it directly, so there's no online checkout for this one.",
  commercial_low_confidence_site_confirmation: "we just need a quick site confirmation to finalize this commercial estimate. Your Waves account manager will confirm the price with you directly, so there's no online checkout for this one.",
};

function QuoteRequiredCard({ who, quoteReason }) {
  const hold = ACCOUNT_MANAGER_HOLDS[quoteReason];
  if (hold) {
    return (
      <CallUsCard accent="#F97316" title="Your account manager will finalize this.">
        Hi {who} — {hold} Questions? Call <PhoneLink />.
      </CallUsCard>
    );
  }
  const reasonText = quoteReason ? quoteRequiredReasonText({ reason: quoteReason }, '') : '';
  return (
    <CallUsCard accent="#F97316" title="This treatment needs an inspection.">
      Hi {who} — this estimate includes a treatment that needs a custom quote before it can be accepted online.
      {' '}Call <PhoneLink /> and we'll finish it with you.
      {reasonText ? (
        <div style={{
          marginTop: 12, padding: '12px 12px', border: '1px solid #FED7AA', borderRadius: 10,
          background: '#FFF7ED', color: W.noticeText, fontWeight: 700,
        }}>
          {reasonText}
        </div>
      ) : null}
    </CallUsCard>
  );
}

export default function TerminalStateCard({ state, customerFirstName, address, quoteReason, isProposal = false, cta = null, ...appointment }) {
  const who = customerFirstName || 'there';
  if (state === 'accepted') return <AcceptedCard who={who} address={address} {...appointment} />;
  if (state === 'declined') {
    return (
      <CallUsCard accent={W.red} title="This estimate was declined.">
        Changed your mind, {who}? Give us a call and we'll put together a fresh quote.
      </CallUsCard>
    );
  }
  if (state === 'quote_required') {
    return isProposal ? <ProposalNextSteps cta={cta} /> : <QuoteRequiredCard who={who} quoteReason={quoteReason} />;
  }
  // expired (or anything else)
  return (
    <CallUsCard accent={W.textCaption} title="This estimate has expired.">
      Hi {who} — prices for {address || 'your property'} have shifted since we wrote this quote.
      {' '}Give us a minute on the phone and we'll refresh the numbers.
    </CallUsCard>
  );
}
