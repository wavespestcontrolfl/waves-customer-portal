import { useEffect, useRef, useState } from 'react';
import { perApplicationNetForFrequency } from './PriceCard';
import './website-estimate.css';

const CADENCE_NAMES = { 4: 'Quarterly', 6: 'Bi-Monthly', 9: 'Seasonal', 12: 'Monthly' };
const CADENCE_COUNTS = { quarterly: 4, bimonthly: 6, bi_monthly: 6, monthly: 12, seasonal9: 9 };
const ONE_TIME_NAMES = { one_time_pest: 'Pest Control Service', one_time_lawn: 'Lawn Care Service' };
const money = value => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

// A one-time row with no price of its own. Free termite station setup says so in place of the price.
function includedWords(item) {
  if (item.kind !== 'included') return { unit: '' };
  return item.waived && item.service === 'termite_bait_installation' ? { unit: '', priceWords: 'No charge' } : { unit: 'Included' };
}

function applicationCount(frequency) {
  return Number(frequency?.visitsPerYear || frequency?.perServiceTreatments?.[0]?.visitsPerYear)
    || CADENCE_COUNTS[frequency?.key] || null;
}

// `stage` rides the step message so the host page (the website's estimate
// dialog) knows where the customer got to — 'booked' once the success card
// is up — without reading anything inside the frame.
export function WebsiteEstimateFrame({ title, timer, stage = null, children }) {
  const frameRef = useRef(null);
  useEffect(() => {
    if (window.parent === window || !document.referrer) return undefined;
    let origin;
    try { origin = new URL(document.referrer).origin; } catch { return undefined; }
    const reportHeight = () => window.parent.postMessage({
      type: 'waves:estimate-height', height: Math.ceil(frameRef.current?.getBoundingClientRect().height || 700),
    }, origin);
    const observer = new ResizeObserver(reportHeight);
    if (frameRef.current) observer.observe(frameRef.current);
    reportHeight();
    window.parent.postMessage({ type: 'waves:estimate-step', stage }, origin);
    return () => observer.disconnect();
  }, [title, stage]);
  return (
    <section ref={frameRef} className={`website-estimate${new URLSearchParams(window.location.search).get('embed') === '1' ? ' website-estimate-embedded' : ''}`} aria-label={title || 'Your estimate'}>
      <div className="website-estimate-content">
        <div className="website-progress" aria-hidden="true" />
        {timer ? <div className="website-timer">{timer}</div> : null}
        {title ? <h2 tabIndex={-1}>{title}</h2> : null}
        {children}
      </div>
    </section>
  );
}

function formatServiceTitle(count, frequency, sectionLabel) {
  return `${CADENCE_NAMES[count] || frequency?.label || 'Recurring'} ${sectionLabel} Service`.replace(/\bService Service\b/g, 'Service');
}

function findMatchingCombo(combos, services, selected, overrideKey, overrideFrequency) {
  if (!Array.isArray(combos) || !combos.length) return null;
  const axisKeys = Object.keys(combos[0]?.selection || {});
  if (!axisKeys.length) return null;
  const target = {};
  for (const axis of axisKeys) {
    if (axis === overrideKey) {
      target[axis] = overrideFrequency;
      continue;
    }
    const section = services.find(item => item.key === axis);
    if (!section) return null;
    const key = selected?.[section.key] || section.defaultFrequencyKey || section.frequencies?.[0]?.key;
    if (!key) return null;
    target[axis] = key;
  }
  return combos.find(combo => axisKeys.every(axis => combo.selection?.[axis] === target[axis])) || null;
}

function resolveFrequencyRow({ section, frequency, isSelected, services, selected, combinedFrequency, serviceCadenceCombos }) {
  const combo = findMatchingCombo(serviceCadenceCombos, services, selected, section.key, frequency?.key);
  const matchedRow = (combo || (isSelected ? combinedFrequency : null))
    ?.perServiceTreatments?.find(item => item.service === section.key);
  const count = Number(matchedRow?.visitsPerYear) || applicationCount(frequency);
  const amount = matchedRow
    ? perApplicationNetForFrequency({ perServiceTreatments: [matchedRow] })
    : perApplicationNetForFrequency(frequency);
  return {
    key: frequency?.key || section.key,
    label: formatServiceTitle(count, frequency, section.label),
    amount,
    unit: 'per application',
    cadence: count ? `${count}x /yr` : null,
    isMostPopular: count === 4 && (section.isPest === true || section.key === 'pest_control'),
  };
}

// Presentation over the existing estimate selections and booking components.
// Every amount, frequency, slot, consent, and payment action comes from the
// canonical estimate page; this component creates no API or Stripe requests.
export default function WebsiteEstimateFlow({
  services, selected, onFrequencyChange, lockedSection, oneTime,
  oneTimeBreakdown, combinedFrequency, serviceCadenceCombos = [], fees, bookingContent, reviewContent,
  reviewing, busy, timer, phone, phoneHref, canBook, error, callbackContent, textUsContent = null, quoteNotice,
  bookLabel = 'Book My Service →', bookingTitle = 'Schedule Your Service', reviewTitle = 'Confirm Your Booking',
}) {
  const [booking, setBooking] = useState(false);
  const rootRef = useRef(null);
  const title = reviewing ? reviewTitle
    : booking ? bookingTitle : 'Your Quote';

  useEffect(() => {
    rootRef.current?.querySelector('h2')?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [title]);

  const recurringSections = oneTime ? [] : services.filter(section => section.isRecurring);
  const recurringGroups = recurringSections.map(section => {
    const frequencies = Array.isArray(section.frequencies) ? section.frequencies : [];
    const selectedFrequency = frequencies.find(item => item.key === selected?.[section.key])
      || frequencies.find(item => item.key === section.defaultFrequencyKey)
      || frequencies[0];
    const interactive = frequencies.length > 1 && !lockedSection(section);
    const options = (interactive ? frequencies : [selectedFrequency].filter(Boolean)).map(frequency => {
      const isSelected = frequency?.key === selectedFrequency?.key;
      return {
        ...resolveFrequencyRow({
          section, frequency, isSelected, services: recurringSections, selected, combinedFrequency, serviceCadenceCombos,
        }),
        isSelected,
      };
    });
    const activeOption = options.find(option => option.isSelected) || options[0] || null;
    return { key: section.key, label: section.label, interactive, options, activeOption };
  });

  const oneTimeRows = (oneTimeBreakdown?.items || [])
    .filter(item => !fees.some(fee => fee.service && fee.service === item.service))
    .map((item, index) => ({
      key: `${item.service || item.label}-${index}`,
      label: item.kind === 'discount' ? item.label : `One-Time ${ONE_TIME_NAMES[item.service] || String(item.label || 'Service').replace(/^one[- ]time\s+/i, '')}`,
      amount: item.amount, ...includedWords(item),
    }));

  const selectedRows = [
    ...recurringGroups.map(group => group.activeOption).filter(Boolean),
    ...oneTimeRows,
  ];
  const fullyPriced = selectedRows.length > 0 && selectedRows.every(row => row.amount != null && Number.isFinite(Number(row.amount)));

  return (
    <div ref={rootRef}>
      <WebsiteEstimateFrame title={title} timer={reviewing ? timer : null}>
        {reviewing ? <div className="website-booking">{reviewContent}</div> : booking ? (
          <div className="website-booking">
            {bookingContent}
            <button type="button" className="website-link" disabled={busy} onClick={() => setBooking(false)}>← Back to Quote</button>
          </div>
        ) : (
          <>
            {recurringGroups.map(group => (
              group.interactive ? (
                <div className="website-cadence-group" key={group.key} role="group" aria-label={`${group.label} plan options`}>
                  {recurringGroups.length > 1 ? <h3 className="website-cadence-heading">{group.label}</h3> : null}
                  <div className="website-cadences">
                    {group.options.map(option => (
                      <button
                        type="button"
                        key={option.key}
                        className="website-cadence-option"
                        aria-pressed={option.isSelected}
                        disabled={busy || Boolean(quoteNotice)}
                        onClick={() => onFrequencyChange(group.key, option.key)}
                      >
                        <span className="website-cadence-copy">
                          <span className="website-cadence-title">
                            <strong>{option.label}</strong>
                            {option.isMostPopular ? <span className="website-popular-badge">Most Popular</span> : null}
                          </span>
                          {option.cadence ? <small>{option.cadence}</small> : null}
                        </span>
                        <span className="website-cadence-price">
                          <strong>{option.amount != null && Number.isFinite(Number(option.amount)) ? money(option.amount) : 'We’ll confirm your price'}</strong>
                          {option.unit ? <span>{option.unit}</span> : null}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : group.activeOption ? (
                <div className="website-price-row" key={group.key}>
                  <h3>{group.activeOption.label}</h3>
                  <strong>{group.activeOption.amount != null && Number.isFinite(Number(group.activeOption.amount)) ? money(group.activeOption.amount) : 'We’ll confirm your price'}</strong>
                  <small>{group.activeOption.cadence}</small>
                  {group.activeOption.unit ? <span>{group.activeOption.unit}</span> : null}
                </div>
              ) : null
            ))}
            {oneTimeRows.map(row => (
              <div className="website-price-row" key={row.key}>
                <h3>{row.label.replace(/\bService Service\b/g, 'Service')}</h3>
                <strong>{row.priceWords || (row.amount != null && Number.isFinite(Number(row.amount)) ? money(row.amount) : 'We’ll confirm your price')}</strong>
                <small>{row.cadence}</small>
                {row.unit ? <span>{row.unit}</span> : null}
              </div>
            ))}
            {fees.map(fee => (
              <div className="website-fee-note" key={fee.service || fee.label}>
                <strong>{money(fee.amount)} {fee.service === 'waveguard_setup' ? 'one-time initial setup fee' : fee.label}</strong>
                <span>Added to your first application.</span>
                {fee.waivedWithPrepay ? <span>Waived when you prepay for the year.</span> : null}
              </div>
            ))}
            {/* A notice the page owns (a refused plan quote's banner) takes the place of booking and of the contact line. */}
            {quoteNotice || (canBook && fullyPriced ? <button type="button" className="website-primary" onClick={() => setBooking(true)}>{bookLabel}</button>
              : <p>Our team will contact you to arrange your service.</p>)}
            <div className="website-contact-actions">
              {callbackContent}
              <a className="website-secondary" href={phoneHref} aria-label={`Call Waves at ${phone}`}>Call Waves</a>
            </div>
          </>
        )}
        {!reviewing ? textUsContent : null}
        {!reviewing ? error : null}
      </WebsiteEstimateFrame>
    </div>
  );
}
