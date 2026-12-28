import { AlertTriangle, CheckCircle2, Eye, Shield } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';
import { ChipGroup } from './SpecialtyVisualsPrimitives';

function palmCaption(visual) {
  if (visual.inspectionOnly) return 'Palm Evaluation Documented';
  if (visual.palmsServiced) {
    return `${visual.palmsServiced} Palm${visual.palmsServiced === 1 ? '' : 's'} Treated`;
  }
  return 'Systemic Uptake Active';
}

export function PalmInjectionVisual({ visual }) {
  const animated = !visual.inspectionOnly;
  const metaParts = [
    visual.speciesLabel ? `Species: ${visual.speciesLabel}` : null,
    visual.palmCondition ? `Condition: ${visual.palmCondition}` : null,
  ].filter(Boolean);

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <svg viewBox="0 0 360 116" role="img" aria-label={visual.title} style={{ width: '100%', maxHeight: 124, display: 'block' }}>
          <path d="M168 88 C172 62, 174 44, 176 28 L184 28 C186 44, 188 62, 192 88 Z" fill={COLORS.sand || '#d4a373'} stroke={COLORS.glassNavy} strokeWidth="2" />
          <path d="M180 28 C154 14, 134 20, 122 30 M180 28 C160 8, 142 8, 132 14 M180 28 C206 14, 226 20, 238 30 M180 28 C200 8, 218 8, 228 14" fill="none" stroke={COLORS.green} strokeWidth="3.5" strokeLinecap="round" />
          {animated ? (
            [74, 58, 42].map((cy, idx) => (
              <circle
                key={cy}
                cx="180"
                cy={cy}
                r="4"
                fill={COLORS.wavesBlue}
                className="sv-flow-up"
                style={{ animationDelay: `${idx * 0.35}s` }}
              />
            ))
          ) : (
            <circle cx="180" cy="48" r="24" fill="none" stroke={COLORS.slate400} strokeWidth="2" strokeDasharray="5 4" />
          )}
          <text x="180" y="109" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
            {palmCaption(visual)}
          </text>
        </svg>
      </div>

      {metaParts.length > 0 && (
        <div className="sv-detail-box">
          <strong>{metaParts.join(' · ')}</strong>
        </div>
      )}

      <ChipGroup label="Palms & Locations" items={visual.treatedAreas} sealStyle={animated} />
      <ChipGroup label="Canopy & Nutrient Observations" items={visual.observations} />
      <ChipGroup label="Work Completed" items={visual.workCompleted} />
      <ChipGroup label="Care Recommendations" items={visual.checklist} />
    </div>
  );
}

export function TermiteBarrierVisual({ visual }) {
  const animated = !visual.inspectionOnly;
  const infoParts = [
    visual.targetTermite ? `Focus: ${visual.targetTermite}` : null,
    visual.methodLabel ? `Method: ${visual.methodLabel}` : null,
    visual.measurementNote || null,
  ].filter(Boolean);

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <svg viewBox="0 0 360 96" role="img" aria-label={visual.title} style={{ width: '100%', maxHeight: 104, display: 'block' }}>
          <rect x="44" y="20" width="272" height="44" rx="8" fill={COLORS.white} stroke={COLORS.glassNavy} strokeWidth="2.5" />
          <line
            x1="44"
            y1="72"
            x2="316"
            y2="72"
            stroke={animated ? COLORS.green : COLORS.slate400}
            strokeWidth="3.5"
            strokeDasharray="8 5"
          />
          {[76, 180, 284].map((cx) => (
            <circle
              key={cx}
              cx={cx}
              cy="72"
              r="7"
              fill={animated ? COLORS.green : COLORS.white}
              stroke={animated ? COLORS.green : COLORS.slate400}
              strokeWidth="2.5"
              className={animated ? 'sv-seal-pulse' : undefined}
            />
          ))}
          <text x="180" y="47" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
            {animated ? 'Documented Structural Shield' : 'Accessible Zones Checked'}
          </text>
          <text x="180" y="92" textAnchor="middle" fontSize="14" fontWeight="600" fill={COLORS.slate600}>
            {visual.subtype === 'foam_borate' ? 'Wood & Void Protection Zone' : 'Foundation Perimeter Zone'}
          </text>
        </svg>
      </div>

      {infoParts.length > 0 && (
        <div className="sv-detail-box">
          <strong>{infoParts.join(' · ')}</strong>
        </div>
      )}

      <ChipGroup label="Areas Addressed" items={visual.treatedAreas} sealStyle={animated} />
      {visual.scopeNote && <p className="sv-scope-note">{visual.scopeNote}</p>}
    </div>
  );
}

export function StingingInsectsVisual({ visual }) {
  const isReferral = visual.subtype === 'honey_bee_referral';
  const accent = isReferral ? COLORS.amber || '#d97706' : (visual.inspectionOnly ? COLORS.slate400 : COLORS.wavesBlue);

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <svg viewBox="0 0 360 94" role="img" aria-label={visual.title} style={{ width: '100%', maxHeight: 102, display: 'block' }}>
          <circle cx="180" cy="40" r="24" fill="none" stroke={accent} strokeWidth="2.5" strokeDasharray={isReferral ? '5 4' : undefined} className={!visual.inspectionOnly ? 'sv-nozzle-ring' : undefined} />
          <circle cx="180" cy="40" r="10" fill={COLORS.white} stroke={COLORS.glassNavy} strokeWidth="2.5" />
          <text x="180" y="84" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
            {isReferral ? 'FDACS Live-Removal Eligibility (5E-14.151)' : (visual.inspectionOnly ? 'Visual Nest Survey Only' : 'Nest Buffer & Settlement Margin')}
          </text>
        </svg>
      </div>

      {visual.followupWindow && (
        <div className="sv-detail-box" style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          {isReferral
            ? <AlertTriangle size={18} color={COLORS.amber || '#d97706'} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
            : <CheckCircle2 size={18} color={COLORS.wavesBlue} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />}
          <span>{visual.followupWindow}</span>
        </div>
      )}

      <ChipGroup label="Locations Noted" items={visual.treatedAreas} sealStyle={!visual.inspectionOnly && !isReferral} />
      <ChipGroup label="Customer Safety & Follow-Up Guidance" items={visual.checklist} />
    </div>
  );
}

export function LawnAddonVisual({ visual }) {
  const animated = !visual.inspectionOnly;
  const xs = [66, 122, 180, 238, 294];

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <svg viewBox="0 0 360 98" role="img" aria-label={visual.title} style={{ width: '100%', maxHeight: 106, display: 'block' }}>
          <rect x="28" y="34" width="304" height="36" rx="8" fill={COLORS.white} stroke={COLORS.glassNavy} strokeWidth="2" />
          <line x1="28" y1="34" x2="332" y2="34" stroke={COLORS.green} strokeWidth="4" />
          {xs.map((x, idx) => (
            <g key={x}>
              <line x1={x} y1="36" x2={x} y2="64" stroke={COLORS.wavesBlue} strokeWidth="3" strokeDasharray="4 3" />
              {animated && (
                <circle
                  cx={x}
                  cy="54"
                  r="4"
                  fill={COLORS.green}
                  className="sv-flow-up"
                  style={{ animationDelay: `${idx * 0.25}s` }}
                />
              )}
            </g>
          ))}
          <text x="180" y="90" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
            {animated ? 'Root-Zone Profile Active' : 'Turf Profile Assessed'}
          </text>
        </svg>
      </div>

      <ChipGroup label="Turf Zones Addressed" items={visual.treatedAreas} sealStyle={animated} />
      <ChipGroup label="Aftercare Guidance" items={visual.checklist} />
    </div>
  );
}

function habitatDiagramCaption(visual) {
  if (visual.family === 'non_wdo_inspection') return 'Accessible Zones Inspected (Non-WDO)';
  if (visual.inspectionOnly) return 'Visual Review Only';
  if (visual.family === 'fire_ants') return 'Colony Bait Transfer Path';
  if (visual.family === 'one_time_and_event') return 'Event & Perimeter Readiness';
  return 'Shaded Edge Habitat Buffer';
}

export function HabitatShieldVisual({ visual }) {
  const animated = !visual.inspectionOnly;
  const Icon = visual.family === 'non_wdo_inspection' ? Eye : Shield;
  const items = visual.checklist?.length ? visual.checklist : visual.defaultGuidance;

  return (
    <div style={{ fontFamily: FONTS.body }}>
      <div className="sv-visual-stage">
        <svg viewBox="0 0 360 92" role="img" aria-label={visual.title} style={{ width: '100%', maxHeight: 100, display: 'block' }}>
          <rect x="34" y="16" width="292" height="46" rx="14" fill={COLORS.white} stroke={animated ? COLORS.wavesBlue : COLORS.slate400} strokeWidth="2.5" strokeDasharray={animated ? undefined : '6 4'} />
          {[96, 180, 264].map((cx) => (
            <circle
              key={cx}
              cx={cx}
              cy="39"
              r="9"
              fill={animated ? COLORS.green : COLORS.slate400}
              className={animated ? 'sv-seal-pulse' : undefined}
            />
          ))}
          <text x="180" y="83" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLORS.glassNavy}>
            {habitatDiagramCaption(visual)}
          </text>
        </svg>
      </div>

      <ChipGroup
        label={visual.family === 'non_wdo_inspection' ? 'Areas Inspected' : 'Areas Addressed'}
        items={visual.treatedAreas}
        sealStyle={animated}
      />
      <ChipGroup
        label={visual.family === 'one_time_and_event' ? 'Site & Weather Notes' : 'Observations Noted'}
        items={visual.observations}
      />
      <ChipGroup label="Access & Inspection Limitations" items={visual.limitations} />
      {Array.isArray(items) && items.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, fontWeight: 700, color: COLORS.slate600 }}>
            <Icon size={16} aria-hidden="true" />
            <span>Customer Next Steps & Guidance</span>
          </div>
          <div className="sv-chip-row">
            {items.map((item) => (
              <span key={item} className="sv-chip">{item}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
