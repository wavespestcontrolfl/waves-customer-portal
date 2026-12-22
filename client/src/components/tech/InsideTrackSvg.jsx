import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../ui';

const W = 320;
const H = 180;
const PAD = 24;

function haversineMeters(a, b) {
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLng = ((b[1] - a[1]) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2
    + Math.cos((a[0] * Math.PI) / 180) * Math.cos((b[0] * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function projectPoints(points) {
  const meanLat = points.reduce((s, p) => s + p[0], 0) / points.length;
  const cosLat = Math.max(0.2, Math.cos((meanLat * Math.PI) / 180));
  const raw = points.map(([lat, lng]) => [lng * cosLat, -lat]);
  const xs = raw.map((p) => p[0]);
  const ys = raw.map((p) => p[1]);
  const minX = Math.min(...xs); const maxX = Math.max(...xs);
  const minY = Math.min(...ys); const maxY = Math.max(...ys);
  const spanX = Math.max(maxX - minX, 0.0002);
  const spanY = Math.max(maxY - minY, 0.0002);
  const scale = Math.min((W - PAD * 2) / spanX, (H - PAD * 2) / spanY);
  const ox = (W - spanX * scale) / 2;
  const oy = (H - spanY * scale) / 2;
  const mapPoint = ([lat, lng]) => [
    Math.round((ox + (lng * cosLat - minX) * scale) * 10) / 10,
    Math.round((oy + (-lat - minY) * scale) * 10) / 10,
  ];
  let totalMeters = 0;
  for (let i = 1; i < points.length; i += 1) totalMeters += haversineMeters(points[i - 1], points[i]);
  return { projected: points.map(mapPoint), mapPoint, totalMeters };
}

function fmtDistance(meters) {
  const miles = meters / 1609.344;
  if (miles >= 0.2) return `${miles.toFixed(1)} mi`;
  return `${Math.max(50, Math.round((meters * 3.28084) / 50) * 50)} ft`;
}

export default function InsideTrackSvg({ points, entryLabel = 'Visitor gate' }) {
  const [liveOn, setLiveOn] = useState(false);
  const [livePos, setLivePos] = useState(null);
  const [gpsError, setGpsError] = useState('');
  const watchIdRef = useRef(null);

  const valid = useMemo(
    () => (Array.isArray(points) ? points.filter((p) => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))).map((p) => [Number(p[0]), Number(p[1])]) : []),
    [points],
  );
  const geo = useMemo(() => (valid.length >= 2 ? projectPoints(valid) : null), [valid]);

  useEffect(() => {
    if (!liveOn) return undefined;
    if (typeof navigator === 'undefined' || typeof navigator.geolocation?.watchPosition !== 'function') {
      setGpsError('Phone GPS is not available in this browser.');
      setLiveOn(false);
      return undefined;
    }
    setGpsError('');
    const id = navigator.geolocation.watchPosition(
      (pos) => setLivePos([pos.coords.latitude, pos.coords.longitude]),
      () => { setGpsError('Could not read live GPS position.'); setLiveOn(false); },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 },
    );
    watchIdRef.current = id;
    return () => {
      if (watchIdRef.current !== null && typeof navigator.geolocation?.clearWatch === 'function') {
        navigator.geolocation.clearWatch(watchIdRef.current);
      }
      watchIdRef.current = null;
    };
  }, [liveOn]);

  if (!geo) return null;
  const start = geo.projected[0];
  const end = geo.projected[geo.projected.length - 1];
  const polyline = geo.projected.map(([x, y]) => `${x},${y}`).join(' ');
  const dot = livePos ? geo.mapPoint(livePos) : null;
  const dotInView = dot && dot[0] >= 4 && dot[0] <= W - 4 && dot[1] >= 4 && dot[1] <= H - 4;

  return (
    <div data-testid="inside-track-svg" className="mt-2 rounded-sm border border-solid border-zinc-200 bg-zinc-50 p-2.5">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-14 text-ink-secondary">
        <span className="font-medium text-zinc-900">Recorded inside path · {fmtDistance(geo.totalMeters)} (works offline)</span>
        <Button density="touch" variant={liveOn ? 'ghost' : 'primary'} onClick={() => { setLivePos(null); setGpsError(''); setLiveOn((v) => !v); }}>
          {liveOn ? 'Hide my GPS dot' : 'Show my GPS dot'}
        </Button>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Recorded path from ${entryLabel} to house`} className="block w-full max-w-lg rounded-sm border border-solid border-zinc-200 bg-white">
        <text x={W - 14} y={16} textAnchor="middle" fontSize="11" fontWeight="700" fill="#71717a">N</text>
        <polyline points={polyline} fill="none" stroke="#065A8C" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
        {/* A class, not a fill attribute: the dark theme turns near-black fills light, which hid the white G. */}
        <circle cx={start[0]} cy={start[1]} r="7" className="fill-zinc-600" />
        <text x={start[0]} y={start[1] + 3.5} textAnchor="middle" fontSize="9" fontWeight="700" fill="#ffffff">G</text>
        <circle cx={end[0]} cy={end[1]} r="7" fill="#065A8C" />
        <text x={end[0]} y={end[1] + 3.5} textAnchor="middle" fontSize="9" fontWeight="700" fill="#ffffff">H</text>
        {dotInView && <circle data-testid="inside-track-live-dot" cx={dot[0]} cy={dot[1]} r="5" fill="#2563eb" stroke="#ffffff" strokeWidth="2" />}
      </svg>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-14 text-ink-secondary">
        <span><strong>G</strong> {entryLabel} → <strong>H</strong> House</span>
        {liveOn && dot && !dotInView && <span>You are outside this community path right now.</span>}
      </div>
      {gpsError && <div className="mt-1 text-14 text-alert-fg">{gpsError}</div>}
    </div>
  );
}
