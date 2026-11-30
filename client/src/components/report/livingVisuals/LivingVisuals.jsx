import { useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ShieldCheck } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';
import { CUSTOMER_SURFACE } from '../../../theme-customer';
import './livingVisuals.css';

const TONE_ACCENT = {
  good: { ring: COLORS.blueDark || '#0A7EC2', badge: '#1B6B3A', fill: '#EDF6FC' },
  watch: { ring: COLORS.blueDark || '#0A7EC2', badge: COLORS.glassNavy, fill: '#EDF6FC' },
  attention: { ring: COLORS.red, badge: COLORS.red, fill: '#FEF2F2' },
};

function toneAccent(tone) {
  return TONE_ACCENT[tone] || TONE_ACCENT.good;
}

/**
 * Animated protection shield emblem for Pest, Mosquito, and Termite V2 heroes.
 * Pure SVG + CSS keyframes — $0/mo, settles cleanly in print and reduced-motion.
 */
export function BarrierShieldSvg({ tone = 'good', live = true, variant = 'home', size = 68 }) {
  const accent = toneAccent(tone);
  const strokeInk = COLORS.glassNavy;
  return (
    <svg
      viewBox="0 0 120 120"
      width={size}
      height={size}
      aria-hidden="true"
      className={live ? 'wv-live' : undefined}
      style={{ display: 'block', flexShrink: 0 }}
    >
      <circle cx="60" cy="60" r="46" fill="none" stroke={accent.ring} strokeWidth="2" opacity="0.35" className="wv-sonar-ring wv-sonar-ring--1" />
      <circle cx="60" cy="60" r="46" fill="none" stroke={accent.ring} strokeWidth="2" opacity="0.25" className="wv-sonar-ring wv-sonar-ring--2" />
      <circle cx="60" cy="60" r="42" fill={accent.fill} stroke={strokeInk} strokeWidth="2.5" />

      {variant === 'yard' ? (
        <>
          <path d="M36 74 Q60 58 84 74" fill="none" stroke={strokeInk} strokeWidth="2.5" strokeLinecap="round" />
          <path d="M44 64 Q60 52 76 64" fill="none" stroke={accent.ring} strokeWidth="2.5" strokeLinecap="round" />
          <path d="M60 34 C51 42 50 52 60 57 C70 52 69 42 60 34 Z" fill="#FFFFFF" stroke={strokeInk} strokeWidth="2.2" strokeLinejoin="round" />
        </>
      ) : variant === 'station' ? (
        <>
          <circle cx="60" cy="60" r="24" fill="none" stroke={strokeInk} strokeWidth="2" strokeDasharray="5 4" />
          <path d="M60 40 L74 47 V61 C74 70 67 76 60 79 C53 76 46 70 46 61 V47 Z" fill="#FFFFFF" stroke={strokeInk} strokeWidth="2.4" strokeLinejoin="round" />
          <circle cx="60" cy="36" r="4" fill={accent.ring} />
          <circle cx="84" cy="60" r="4" fill={accent.ring} />
          <circle cx="60" cy="84" r="4" fill={accent.ring} />
          <circle cx="36" cy="60" r="4" fill={accent.ring} />
        </>
      ) : (
        <>
          <path d="M60 34 L82 50 V78 H38 V50 Z" fill="#FFFFFF" stroke={strokeInk} strokeWidth="2.5" strokeLinejoin="round" />
          <path d="M53 78 V62 H67 V78" fill="#D5E8F5" stroke={strokeInk} strokeWidth="2" />
        </>
      )}

      <circle cx="88" cy="34" r="12" fill={accent.badge} />
      {tone === 'attention' ? (
        <>
          <line x1="88" y1="28.5" x2="88" y2="35" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" />
          <circle cx="88" cy="39" r="1.4" fill="#FFFFFF" />
        </>
      ) : (
        <path d="M83 34 L86.5 37.5 L93 30.5" fill="none" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  );
}

/**
 * Animated radial visit-progress ring (e.g., Cockroach "Treatment 2 of 3").
 * Renders only when both current and total are positive numbers.
 */
export function VisitProgressRing({ current, total, label = 'Treatment progress', tone = 'good', live = true, size = 76 }) {
  const cur = Number(current);
  const tot = Number(total);
  if (!Number.isFinite(cur) || !Number.isFinite(tot) || cur <= 0 || tot <= 0) return null;
  const clamped = Math.min(cur, tot);
  const pct = clamped / tot;
  const r = 34;
  const circ = Math.round(2 * Math.PI * r);
  const offset = Math.round(circ * (1 - pct));
  const accent = toneAccent(tone);

  return (
    <svg
      viewBox="0 0 92 92"
      width={size}
      height={size}
      role="img"
      aria-label={`${label}: ${cur} of ${tot}`}
      className={live ? 'wv-live' : undefined}
      style={{
        display: 'block',
        flexShrink: 0,
        '--wv-ring-circ': circ,
        '--wv-ring-offset': offset,
      }}
    >
      <circle cx="46" cy="46" r={r} fill="none" stroke="rgba(4, 57, 94, 0.14)" strokeWidth="8" />
      <circle
        cx="46"
        cy="46"
        r={r}
        fill="none"
        stroke={accent.badge}
        strokeWidth="8"
        strokeLinecap="round"
        strokeDasharray={circ}
        strokeDashoffset={offset}
        transform="rotate(-90 46 46)"
        className="wv-ring-progress"
      />
      <text
        x="46"
        y="52"
        textAnchor="middle"
        fontSize="18"
        fontWeight="700"
        fill={COLORS.glassNavy}
        style={{ fontFamily: FONTS.body }}
      >
        {cur}/{tot}
      </text>
    </svg>
  );
}

/**
 * Completed-visit protection streak badge (driven by server completed-visit count per #7028).
 * Renders nothing for first-time customers (< 2 completed visits).
 */
export function ProtectionStreakChip({ streak }) {
  if (!streak || Number(streak.completedVisits) < 2 || !streak.label) return null;
  return (
    <div className="wv-streak-chip" data-testid="protection-streak-chip">
      <ShieldCheck size={16} strokeWidth={2.2} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span>{streak.label}</span>
    </div>
  );
}

/**
 * Warm technician attribution strip inside V2 heroes (Wave 2 Tech Care Card).
 * Only surfaces facts actually present on the visit payload.
 */
export function TechCareStrip({ techCare }) {
  const [imgFailed, setImgFailed] = useState(false);
  if (!techCare?.name) return null;
  const name = String(techCare.name).trim();
  if (!name) return null;
  const initial = name.charAt(0).toUpperCase();
  const metaParts = [techCare.verifiedLine, techCare.memberBadge].filter(Boolean);

  return (
    <div className="wv-tech-care" data-testid="tech-care-strip">
      <div className="wv-tech-avatar" aria-hidden="true">
        {techCare.photoUrl && !imgFailed ? (
          <img src={techCare.photoUrl} alt="" onError={() => setImgFailed(true)} />
        ) : (
          initial
        )}
      </div>
      <div className="wv-tech-copy">
        <div className="wv-tech-name">{`${name} · Waves Pest Control`}</div>
        {metaParts.length > 0 && (
          <div className="wv-tech-meta">{metaParts.join(' · ')}</div>
        )}
      </div>
    </div>
  );
}

const CARD_STYLE = {
  background: '#FFFFFF',
  border: `1px solid ${CUSTOMER_SURFACE.border}`,
  borderRadius: 16,
  padding: '18px 20px',
  marginBottom: 14,
  fontFamily: FONTS.body,
};

const EYEBROW_STYLE = {
  fontSize: 14,
  fontWeight: 700,
  letterSpacing: '0.07em',
  textTransform: 'uppercase',
  color: CUSTOMER_SURFACE.muted,
  marginBottom: 4,
};

/**
 * Interactive 14-day post-treatment expectation timeline.
 * Live web shows tactile stage tabs; print/PDF prints every stage stacked.
 */
export function FourteenDayTimeline({ stages = [], title = 'What to expect over the next 14 days', print = false }) {
  const baseId = useId();
  const [isBrowserPrinting, setIsBrowserPrinting] = useState(false);
  const tabRefs = useRef([]);
  const validStages = Array.isArray(stages)
    ? stages.filter((s) => s && s.label && s.body)
    : [];
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onBeforePrint = () => flushSync(() => setIsBrowserPrinting(true));
    const onAfterPrint = () => setIsBrowserPrinting(false);
    window.addEventListener('beforeprint', onBeforePrint);
    window.addEventListener('afterprint', onAfterPrint);
    return () => {
      window.removeEventListener('beforeprint', onBeforePrint);
      window.removeEventListener('afterprint', onAfterPrint);
    };
  }, []);

  if (!validStages.length) return null;
  const safeIndex = activeIndex < validStages.length ? activeIndex : 0;
  const current = validStages[safeIndex];
  const showPrintStack = print || isBrowserPrinting;

  const selectStage = (nextIndex) => {
    setActiveIndex(nextIndex);
    tabRefs.current[nextIndex]?.focus();
  };

  const onTabKeyDown = (event, index) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      selectStage((index + 1) % validStages.length);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      selectStage((index - 1 + validStages.length) % validStages.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectStage(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectStage(validStages.length - 1);
    }
  };

  return (
    <section data-glass="card" style={CARD_STYLE} data-section="fourteen-day-timeline">
      <div data-gt="eyebrow" style={EYEBROW_STYLE}>{title}</div>
      {showPrintStack ? (
        <div className="wv-timeline-print-list">
          {validStages.map((stage) => (
            <div key={stage.key || stage.label} className="wv-timeline-panel" style={{ marginTop: 0 }}>
              <strong>{stage.heading || stage.label}:</strong>{' '}
              <span>{stage.body}</span>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="wv-timeline-tabs" role="tablist" aria-label={title}>
            {validStages.map((stage, index) => {
              const selected = index === safeIndex;
              return (
                <button
                  key={stage.key || stage.label}
                  ref={(el) => { tabRefs.current[index] = el; }}
                  id={`${baseId}-tab-${index}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`${baseId}-panel`}
                  tabIndex={selected ? 0 : -1}
                  className="wv-timeline-tab"
                  onClick={() => setActiveIndex(index)}
                  onKeyDown={(e) => onTabKeyDown(e, index)}
                >
                  {stage.label}
                </button>
              );
            })}
          </div>
          <div
            id={`${baseId}-panel`}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-${safeIndex}`}
            className="wv-timeline-panel"
          >
            <strong>{current.heading || current.label}:</strong>{' '}
            <span>{current.body}</span>
          </div>
        </>
      )}
    </section>
  );
}
