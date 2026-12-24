// A bait station on a satellite map, drawn as the real product with its number on
// it (owner 2026-12-23, "with the numbers on top"). The outline around the station
// is the visit's status color, the same color the legend shows; an exception also
// carries a mark, so it reads without color. One drawing for the technician map,
// Customer 360, the customer report and My Plan. A program with no product picture
// (traps) keeps the numbered dot.
import trelona from '../assets/stations/trelona-atbs.webp?inline';
import evoExpress from '../assets/stations/evo-express.webp?inline';
import { productOf } from './stationPinGeometry';

const ART = {
  termite: {
    href: trelona,
    // Cap and body of the Trelona, body of the EVO Express, as shares of the picture.
    outline: [[.08, .04], [.45, 0], [.92, .04], [1, .13], [.89, .21], [.76, .29], [.74, .97], [.5, 1], [.2, .97], [.18, .29], [.11, .21], [0, .13]],
    numberX: 0.47,
    numberY: 0.66,
  },
  rodent: {
    href: evoExpress,
    outline: [[.09, .08], [.4, 0], [.85, .08], [1, .4], [.94, .96], [.09, 1], [.04, .8], [0, .45]],
    numberX: 0.47,
    numberY: 0.6,
  },
};
// An exception's mark, drawn in a 16 x 16 box: an exclamation point, a check, a cross.
const STATUS_MARKS = {
  activity: 'M8 2v7M8 13.5v.01',
  serviced: 'M3 8.5l3.5 4L13 4',
  inaccessible: 'M4 4l8 8M12 4l-8 8',
};
const markLine = { fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' };
// Reads at 11px on a 390px phone.
const NUMBER_SIZE = 21;

const outlined = { fill: '#fff', stroke: '#111827', paintOrder: 'stroke', strokeLinejoin: 'round', textAnchor: 'middle', fontWeight: 700, fontFamily: 'Roboto, Helvetica, Arial, sans-serif' };

function ProductPin({ program, number, status, color, ringColor }) {
  const { width, height } = productOf(program);
  const { href, outline, numberX, numberY } = ART[program];
  const points = outline.map(([x, y]) => `${((x - 0.5) * width).toFixed(1)},${((y - 0.5) * height).toFixed(1)}`).join(' ');
  return (
    <>
      <polygon points={points} fill={ringColor || '#fff'} stroke={ringColor || '#fff'} strokeWidth={9} strokeLinejoin="round" />
      <polygon points={points} fill={color} stroke={color} strokeWidth={6} strokeLinejoin="round" />
      <image href={href} x={-width / 2} y={-height / 2} width={width} height={height} />
      <text {...outlined} x={(numberX - 0.5) * width} y={(numberY - 0.5) * height + 7} fontSize={NUMBER_SIZE} strokeWidth={5}>{number}</text>
      {STATUS_MARKS[status] && (
        <g data-status-mark={status} transform={`translate(${width / 2 - 6} ${-height / 2 - 8})`}>
          <path {...markLine} d={STATUS_MARKS[status]} stroke={color} strokeWidth={8} />
          <path {...markLine} d={STATUS_MARKS[status]} stroke="#fff" strokeWidth={3} />
        </g>
      )}
    </>
  );
}

// The same mark beside its color in a map's legend.
export function LegendMark({ program, status }) {
  if (!productOf(program) || !STATUS_MARKS[status]) return null;
  return (
    <svg aria-hidden="true" width={12} height={12} viewBox="0 0 16 16" data-legend-mark={status}>
      <path {...markLine} d={STATUS_MARKS[status]} stroke="currentColor" strokeWidth={3} />
    </svg>
  );
}

function NumberDot({ number, color, ringColor }) {
  return (
    <>
      <circle cx={0} cy={0} r={12} fill={color} stroke={ringColor || '#fff'} strokeWidth={2.5} />
      <text x={0} y={5} textAnchor="middle" fontSize={14} fontWeight={700} fill="#fff">{number}</text>
    </>
  );
}

// `at` is where the picture goes (stationPinGeometry layoutPins), in map units;
// `scale` keeps the pin the same size on screen whatever the map's zoom.
export function StationPin({ program, at, scale = 1, ...pin }) {
  const isProduct = !!productOf(program);
  const Drawing = isProduct ? ProductPin : NumberDot;
  return (
    <g transform={`translate(${at.x} ${at.y}) scale(${scale})`} data-product-pin={isProduct ? program : undefined}>
      <Drawing program={program} {...pin} />
    </g>
  );
}
