import { useState } from 'react';
import { CheckCircle2, Droplets, Lock, ShieldCheck } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';

export function ChipGroup({ label, items, sealStyle = false }) {
  if (!Array.isArray(items) || !items.length) return null;
  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.slate600 }}>{label}</div>
      <div className="sv-chip-row">
        {items.map((item) => (
          <span key={item} className={sealStyle ? 'sv-chip sv-chip--seal' : 'sv-chip'}>
            {sealStyle && <Lock size={14} aria-hidden="true" />}
            <span>{item}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

export function RodentSuiteVisual({ visual }) {
  const isExclusion = visual.subtype === 'exclusion';
  const showSealBarrier = isExclusion && !visual.inspectionOnly;
  const badgeCount = Math.max(1, Math.min(4, visual.entryPoints?.length || 2));

  return (
    <div style={{ fontFamily: FONTS.body }}>
      {showSealBarrier && (
        <div className="sv-visual-stage" aria-label="Entry-point seal illustration">
          <svg viewBox="0 0 360 76" role="img" aria-label="Rodent exclusion seal barrier" style={{ width: '100%', maxHeight: 82, display: 'block' }}>
            <line x1="28" y1="38" x2="332" y2="38" stroke={COLORS.green} strokeWidth="3" strokeDasharray="6 4" />
            {Array.from({ length: badgeCount }, (_, idx) => {
              const cx = badgeCount === 1 ? 180 : 54 + (idx * 252) / (badgeCount - 1);
              return (
                <g key={cx} className="sv-seal-pulse">
                  <circle cx={cx} cy="38" r="18" fill={COLORS.white} stroke={COLORS.green} strokeWidth="2.5" />
                  <circle cx={cx} cy="38" r="7" fill={COLORS.green} />
                </g>
              );
            })}
            <text x="180" y="72" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
              Structural Entry Barrier Sealed
            </text>
          </svg>
        </div>
      )}

      {visual.summaryLine && (
        <div className="sv-detail-box">
          <strong>{visual.summaryLine}</strong>
        </div>
      )}

      <ChipGroup
        label={showSealBarrier ? 'Sealed & Reinforced Entry Points' : 'Documented Entry Points'}
        items={visual.entryPoints}
        sealStyle={showSealBarrier}
      />
      <ChipGroup label="Materials Applied" items={visual.materials} />
      <ChipGroup label="Work Completed" items={visual.workCompleted} />
      <ChipGroup label="Check Notes" items={visual.checkNotes} />
      <ChipGroup label="Remaining Conditions Noted" items={visual.remainingConcerns} />

      {visual.scopeNote && <p className="sv-scope-note">{visual.scopeNote}</p>}
    </div>
  );
}

export function WavesMisterVisual({ visual }) {
  const hasLevel = typeof visual.tankLevelPct === 'number';
  const fillY = hasLevel ? 99 - Math.round((visual.tankLevelPct / 100) * 81) : 58;
  const centerLabel = hasLevel
    ? `${visual.tankLevelPct}%`
    : (visual.tankGallons ? `${visual.tankGallons} gal` : '--');

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <div className="sv-grid-2" style={{ marginTop: 0, alignItems: 'center' }}>
          <svg viewBox="0 0 180 120" role="img" aria-label={visual.tankStatusLabel || 'Mister tank calibration'} style={{ width: '100%', maxHeight: 130, display: 'block' }}>
            <defs>
              <clipPath id="sv-mister-tank-clip">
                <rect x="44" y="18" width="92" height="78" rx="14" />
              </clipPath>
            </defs>
            <rect x="44" y="18" width="92" height="78" rx="14" fill={COLORS.white} stroke={COLORS.glassNavy} strokeWidth="2.5" />
            {hasLevel ? (
              <g clipPath="url(#sv-mister-tank-clip)">
                <path
                  className="sv-wave-shift"
                  d={`M20 ${fillY} Q55 ${fillY - 6} 90 ${fillY} T160 ${fillY} V110 H20 Z`}
                  fill={COLORS.wavesBlue}
                  fillOpacity="0.28"
                />
              </g>
            ) : (
              <line x1="54" y1="68" x2="126" y2="68" stroke={COLORS.slate400} strokeWidth="2" strokeDasharray="5 4" />
            )}
            <text x="90" y="58" textAnchor="middle" fontSize="16" fontWeight="700" fill={COLORS.glassNavy}>
              {centerLabel}
            </text>
            <text x="90" y="114" textAnchor="middle" fontSize="14" fontWeight="600" fill={COLORS.slate600}>
              {visual.tankStatusLabel}
            </text>
          </svg>

          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 16, fontWeight: 700, color: COLORS.glassNavy }}>
              <Droplets size={18} aria-hidden="true" />
              <span>Automated Nozzle Circuit</span>
            </div>
            <svg viewBox="0 0 220 44" aria-hidden="true" style={{ width: '100%', maxHeight: 44, marginTop: 8, display: 'block' }}>
              {[36, 110, 184].map((x) => (
                <g key={x}>
                  <circle cx={x} cy="22" r="14" fill="none" stroke={COLORS.wavesBlue} strokeWidth="2" className="sv-nozzle-ring" />
                  <circle cx={x} cy="22" r="5" fill={COLORS.wavesBlue} />
                </g>
              ))}
            </svg>
            <div className="sv-chip-row">
              {(visual.scheduleLabels || []).map((slot) => (
                <span key={slot} className="sv-chip sv-chip--seal">{slot}</span>
              ))}
              {visual.nozzleCount && (
                <span className="sv-chip">{`${visual.nozzleCount} Active Nozzles`}</span>
              )}
            </div>
          </div>
        </div>
      </div>

      <ChipGroup label="Protected Yard Zones" items={visual.zoneLabels} />
    </div>
  );
}

export function LifecycleCurveVisual({ visual }) {
  const stages = Array.isArray(visual.stages) ? visual.stages : [];
  const [activeId, setActiveId] = useState(stages[0]?.id || 'stage-0');
  const activeStage = stages.find((s) => s.id === activeId) || stages[0] || null;
  const activeIdx = Math.max(0, stages.findIndex((s) => s.id === activeStage?.id));
  const nodePositions = [
    { x: 56, y: 24 },
    { x: 180, y: 52 },
    { x: 304, y: 80 },
  ];

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <svg viewBox="0 0 360 112" role="img" aria-label={visual.title || 'Elimination timeline curve'} style={{ width: '100%', maxHeight: 118, display: 'block' }}>
          <path
            d="M 36 22 C 120 22, 200 80, 324 82"
            fill="none"
            stroke={COLORS.wavesBlue}
            strokeWidth="3.5"
            strokeLinecap="round"
          />
          {stages.slice(0, 3).map((stage, idx) => {
            const pos = nodePositions[idx] || nodePositions[0];
            const isSelected = idx === activeIdx;
            return (
              <g key={stage.id}>
                <circle
                  cx={pos.x}
                  cy={pos.y}
                  r={isSelected ? 11 : 8}
                  fill={isSelected ? COLORS.green : COLORS.white}
                  stroke={COLORS.glassNavy}
                  strokeWidth="2.5"
                />
                <text x={pos.x} y="106" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
                  {stage.dayLabel}
                </text>
              </g>
            );
          })}
        </svg>

        {stages.length > 0 && (
          <div className="sv-stage-tabs" role="tablist" aria-label="Lifecycle treatment milestones">
            {stages.map((stage) => {
              const selected = activeStage?.id === stage.id;
              return (
                <button
                  key={stage.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`sv-stage-btn${selected ? ' sv-stage-btn--active' : ''}`}
                  onClick={() => setActiveId(stage.id)}
                >
                  <span style={{ fontSize: 14, fontWeight: 700 }}>{stage.dayLabel}</span>
                  <span style={{ fontSize: 14, fontWeight: 600 }}>{stage.title}</span>
                </button>
              );
            })}
          </div>
        )}

        {activeStage && (
          <div className="sv-detail-box" role="tabpanel">
            <strong>{`${activeStage.dayLabel} — ${activeStage.title}: `}</strong>
            <span>{activeStage.summary}</span>
          </div>
        )}
      </div>

      <ChipGroup label="Areas Addressed" items={visual.treatedAreas} />
      <ChipGroup label="Customer Prep & Readiness Checklist" items={visual.checklist} />
      {visual.prepStatus && (
        <div className="sv-scope-note">
          <CheckCircle2 size={15} aria-hidden="true" style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
          {`Recorded prep status: ${visual.prepStatus}`}
        </div>
      )}
    </div>
  );
}

export function GuaranteePill({ badge }) {
  if (!badge?.active) return null;
  return (
    <span className="sv-guarantee-pill" title={badge.detail || badge.label}>
      <ShieldCheck size={16} aria-hidden="true" />
      <span>{badge.label}</span>
    </span>
  );
}
