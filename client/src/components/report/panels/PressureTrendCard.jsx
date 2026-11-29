import { useEffect } from 'react';
import { formatPressureIndex, trackReportEvent } from './reportPanelUtils';

export function PressureTrendChart({ points = [], neighborhood, summary }) {
  const width = 320;
  const height = 120;
  // Equal side padding, so a single point sits in the middle of the plot.
  const padding = { top: 12, right: 36, bottom: 24, left: 36 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;
  const xFor = (index, count = points.length) => {
    if (count <= 1) return padding.left + chartWidth / 2;
    return padding.left + (index * chartWidth) / (count - 1);
  };
  const yFor = (pressureIndex) => {
    const n = Number(pressureIndex);
    const clamped = Number.isFinite(n) ? Math.max(0, Math.min(5, n)) : 0;
    return padding.top + ((5 - clamped) * chartHeight) / 5;
  };
  const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${xFor(index)} ${yFor(point.pressureIndex)}`).join(' ');
  const neighborhoodPoints = neighborhood?.sampleSize >= 20 ? (neighborhood.points || []) : [];
  const neighborhoodPath = neighborhoodPoints
    .map((point, index) => `${index === 0 ? 'M' : 'L'} ${xFor(index, neighborhoodPoints.length)} ${yFor(point.avgPressureIndex)}`)
    .join(' ');

  return (
    <svg
      className="pressure-trend-chart"
      role="img"
      aria-label={summary || 'Pest pressure trend over recent visits'}
      viewBox={`0 0 ${width} ${height}`}
    >
      {[0, 2.5, 5].map((value) => (
        <g key={value}>
          <line x1={padding.left} x2={width - padding.right} y1={yFor(value)} y2={yFor(value)} className="chart-gridline" />
          <text x={padding.left - 8} y={yFor(value)} textAnchor="end" dominantBaseline="middle" className="chart-label">{value}</text>
        </g>
      ))}
      <line x1={padding.left} y1={padding.top} x2={padding.left} y2={height - padding.bottom} className="chart-axis" />
      <line x1={padding.left} y1={yFor(0)} x2={width - padding.right} y2={yFor(0)} className="chart-axis" />
      {neighborhoodPath && <path d={neighborhoodPath} className="neighborhood-pressure-line" fill="none" />}
      {points.length > 1 && <path d={path} className="pressure-line" fill="none" />}
      {points.map((point, index) => (
        <g
          key={point.serviceRecordId ?? index}
          className="pressure-point-hit"
          tabIndex={0}
          role="img"
          aria-label={`${point.label}: ${formatPressureIndex(point.pressureIndex)} pressure index`}
        >
          <title>{`${point.label}: ${formatPressureIndex(point.pressureIndex)} pressure index${point.mainDriver ? ` · ${point.mainDriver}` : ''}`}</title>
          <circle cx={xFor(index)} cy={yFor(point.pressureIndex)} r="10" className="pressure-point-target" />
          <circle cx={xFor(index)} cy={yFor(point.pressureIndex)} r={index === points.length - 1 ? 4 : 3} className="pressure-point" />
          <text x={xFor(index)} y={Math.max(12, yFor(point.pressureIndex) - 10)} textAnchor="middle" className="pressure-value-label">{formatPressureIndex(point.pressureIndex)}</text>
          <text x={xFor(index)} y={height - 6} textAnchor="middle" className="chart-label">{point.label}</text>
        </g>
      ))}
    </svg>
  );
}

export default function PressureTrendCard({ context, neighborhood, mode, token, embedded = false }) {
  useEffect(() => {
    if (mode !== 'live') return;
    trackReportEvent(token, 'pressure_trend_viewed');
  }, [mode, token]);

  if (!context) return null;
  const current = context.current;
  const pressureHeadline = (() => {
    if (context.direction === 'first_visit') return 'Your first pressure marker';
    if (context.direction === 'down') return 'Pressure is moving your way';
    if (context.direction === 'up') return 'Pressure needs a closer watch';
    if (context.direction === 'flat') return 'Pressure is holding steady';
    return 'Pressure snapshot';
  })();
  const Root = embedded ? 'div' : 'section';
  return (
    <Root data-glass={embedded ? undefined : 'card'} className={`${embedded ? 'pressure-trend-card pressure-trend-card-embedded' : 'report-card pressure-trend-card'}`} data-section="pressure-trend">
      <div className="pressure-trend-layout">
        <div>
          {!embedded && <h2>{pressureHeadline}</h2>}
          {/* Embedded inside the Pest Pressure gauge card the gauge's own
              summary already tells the score story — repeat only the
              main-driver line, not the headline/summary (owner 2026-07-30:
              one seamless box, no duplicate copy). */}
          {!embedded && <p className="pressure-summary">{context.customerSummary}</p>}
          {current?.mainDriver && <p className="sr-muted">Main driver this visit: {current.mainDriver}</p>}
        </div>
        <PressureTrendChart points={context.points || []} neighborhood={neighborhood} summary={context.customerSummary} />
      </div>
      {neighborhood?.sampleSize >= 20 && (
        <>
          {neighborhood.customerSummary && (
            <p className="neighborhood-pressure-summary">{neighborhood.customerSummary}</p>
          )}
          <div className="pressure-legend">
            <span>Your home</span>
            <span>Nearby WaveGuard average</span>
          </div>
        </>
      )}
    </Root>
  );
}
