import './specialtyVisuals.css';
import { FONTS } from '../../../theme-brand';
import {
  GuaranteePill,
  LifecycleCurveVisual,
  RodentSuiteVisual,
  WavesMisterVisual,
} from './SpecialtyVisualsPrimitives';
import {
  HabitatShieldVisual,
  LawnAddonVisual,
  PalmInjectionVisual,
  StingingInsectsVisual,
  TermiteBarrierVisual,
} from './SpecialtyRemainingPrimitives';

const BODY_RENDERERS = {
  rodent_suite: (v) => <RodentSuiteVisual visual={v} />,
  waves_mister: (v) => <WavesMisterVisual visual={v} />,
  bed_bug: (v) => <LifecycleCurveVisual visual={v} />,
  flea: (v) => <LifecycleCurveVisual visual={v} />,
  palm_injection: (v) => <PalmInjectionVisual visual={v} />,
  termite_liquid_foam: (v) => <TermiteBarrierVisual visual={v} />,
  stinging_insects: (v) => <StingingInsectsVisual visual={v} />,
  lawn_specialty_addons: (v) => <LawnAddonVisual visual={v} />,
  tick_control: (v) => <HabitatShieldVisual visual={v} />,
  fire_ants: (v) => <HabitatShieldVisual visual={v} />,
  non_wdo_inspection: (v) => <HabitatShieldVisual visual={v} />,
  one_time_and_event: (v) => <HabitatShieldVisual visual={v} />,
};

function renderFamilyBody(visual) {
  const renderFn = BODY_RENDERERS[visual.family];
  return renderFn ? renderFn(visual) : null;
}

export default function SpecialtyReportSection({ visual, live = true }) {
  if (!live || !visual?.family) return null;
  const body = renderFamilyBody(visual);
  if (!body) return null;

  return (
    <section
      data-glass="card"
      className="sv-card"
      data-section={`specialty-visual-${visual.family}`}
      style={{ fontFamily: FONTS.body }}
    >
      <div className="sv-title-row">
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <div className="sv-eyebrow">{visual.eyebrow}</div>
          <h3 className="sv-title" style={{ fontFamily: FONTS.heading }}>{visual.title}</h3>
          {visual.subtitle && <p className="sv-sub">{visual.subtitle}</p>}
        </div>
        <GuaranteePill badge={visual.guaranteeBadge} />
      </div>
      {body}
    </section>
  );
}
