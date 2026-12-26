import { SupportActions } from '../brand';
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

const callCtaStyle = {
  display: 'inline-flex', alignItems: 'center', height: 48, boxSizing: 'border-box',
  marginTop: 16, padding: '0 20px', background: W.blueBright, color: W.white,
  textDecoration: 'none', borderRadius: 12, fontWeight: 600, fontSize: 16,
};

// Holds the account manager settles (a business type to classify, a price range
// too wide to show). No customer inspection is involved.
const QUOTE_REASON_COPY = {
  commercial_risk_type_review: 'This is a commercial service plan. Your Waves account manager will confirm the details with you and finalize it.',
  commercial_low_confidence_site_confirmation: 'We need a quick site visit to finalize this commercial estimate. Your Waves account manager will confirm the price with you.',
};

// The address, a short line and the two ways to reach us. The line says a declined
// estimate was declined, because the page title does not.
function ContactCard({ address, textHref, children }) {
  return (
    <div style={estimateCard()}>
      {address ? <div style={{ fontSize: 16, fontWeight: 600, color: W.navy, lineHeight: 1.5 }}>{address}</div> : null}
      <div style={{ fontSize: 16, color: W.textBody, lineHeight: 1.5, margin: '4px 0 16px' }}>{children}</div>
      <SupportActions textHref={textHref} />
    </div>
  );
}

export default function TerminalStateCard({ state, address, quoteReason, textHref, isProposal = false, cta = null, appointmentLabel = null, appointmentServiceType = null }) {
  const quoteReasonText = quoteReason && !QUOTE_REASON_COPY[quoteReason]
    ? quoteRequiredReasonText({ reason: quoteReason }, '')
    : '';

  if (state === 'accepted') {
    return (
      <div style={{ ...estimateCard(), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 15, color: W.textBody, lineHeight: 1.5 }}>
          Your estimate for {address || 'your property'} is accepted.
        </div>
        {appointmentLabel ? (
          <div style={estimateInnerBox({ marginTop: 16, padding: '16px 16px' })}>
            <div style={{ fontSize: 18, fontWeight: 700, color: W.blueDeeper, lineHeight: 1.35 }}>
              {appointmentLabel}
            </div>
            {appointmentServiceType ? (
              <div style={{ fontSize: 14, color: W.textBody, marginTop: 2 }}>{appointmentServiceType}</div>
            ) : null}
          </div>
        ) : null}
        <div style={{ fontSize: 15, color: W.textBody, lineHeight: 1.5, marginTop: appointmentLabel ? 12 : 4 }}>
          {appointmentLabel
            ? <>Questions? Call <a href={`tel:${WAVES_TEL}`} style={{ color: W.blue }}>{WAVES_PHONE}</a>.</>
            : <>Our team will follow up with the next steps. Questions? Call <a href={`tel:${WAVES_TEL}`} style={{ color: W.blue }}>{WAVES_PHONE}</a>.</>}
        </div>
      </div>
    );
  }

  if (state === 'declined') {
    return (
      <ContactCard address={address} textHref={textHref}>
        This estimate was declined. Changed your mind? Text or call and we’ll put together a new estimate.
      </ContactCard>
    );
  }

  if (state === 'quote_required' && isProposal) {
    return (
      <div data-glass="card" data-testid="proposal-next-steps" style={{ ...estimateCard(), borderTop: '4px solid #F97316' }}>
        <h2 style={{ fontSize: 20, lineHeight: 1.35, fontWeight: 600, color: W.navy, margin: '0 0 8px' }}>What happens next</h2>
        <div style={{ fontSize: 16, color: W.textBody, lineHeight: 1.5 }}>
          {/* The SAME next-step wording as the browser PDF (estimateDocumentNextSteps), so web and PDF agree:
              online signing when the server offers it, else account-manager follow-up. */}
          <NextSteps cta={{ ...(cta || {}), terminalState: 'quote_required' }} authoredProposal onPage />
        </div>
        <a href={`tel:${WAVES_TEL}`} data-glass-accent="" style={callCtaStyle}>Call {WAVES_PHONE}</a>
      </div>
    );
  }

  if (state === 'quote_required') {
    return (
      <ContactCard address={address} textHref={textHref}>
        {QUOTE_REASON_COPY[quoteReason]
          || 'This treatment needs a custom quote before you can approve it online. Text or call and we’ll finish it with you.'}
        {/* The page title already says an inspection is needed. */}
        {quoteReasonText && quoteReasonText !== 'Inspection required' ? <strong style={{ display: 'block', marginTop: 8, color: W.navy }}>{quoteReasonText}</strong> : null}
      </ContactCard>
    );
  }

  // expired (or anything else)
  return (
    <ContactCard address={address} textHref={textHref}>
      Prices may have changed. Text or call and we’ll send you a new estimate.
    </ContactCard>
  );
}
