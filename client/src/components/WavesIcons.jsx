import face from '../assets/waves-face.webp?inline';

// The solid icon set (owner 2026-12-22): the logo mascot's face marks search, beside a filled QR code and
// bell. Each takes the text color around it. Inlined, so a phone with no signal still draws the face.
export function WavesFace({ size = 24, className = '', style }) {
  const mask = `url(${face}) center / contain no-repeat`;
  return <span aria-hidden="true" data-icon="waves-face" className={className}
    style={{ display: 'inline-block', flexShrink: 0, width: size, height: size, backgroundColor: 'currentColor', WebkitMask: mask, mask, ...style }} />;
}

export function SolidQrCode({ size = 21 }) {
  return <svg aria-hidden="true" data-icon="solid-qr" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className="shrink-0">
    {[[2, 2], [13, 2], [2, 13]].map(([x, y]) => <g key={`${x}-${y}`}>
      <rect x={x + 0.8} y={y + 0.8} width="7.4" height="7.4" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <rect x={x + 2.8} y={y + 2.8} width="3.4" height="3.4" rx=".9" />
    </g>)}
    {[[13, 13], [18.6, 13], [15.8, 15.8], [13, 18.6], [18.6, 18.6]].map(([x, y]) => <rect key={`${x}-${y}`} x={x} y={y} width="3.4" height="3.4" rx=".8" />)}
  </svg>;
}

export function SolidBell({ size = 23 }) {
  return <svg aria-hidden="true" data-icon="solid-bell" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className="shrink-0">
    <path d="M12 1.6a1.7 1.7 0 0 0-1.7 1.7v.6C7.2 4.7 5.2 7.3 5.2 10.5c0 4.1-1.2 5.5-2.3 6.7-.8.9-.2 2.2 1 2.2h16.2c1.2 0 1.8-1.3 1-2.2-1.1-1.2-2.3-2.6-2.3-6.7 0-3.2-2-5.8-5.1-6.6v-.6A1.7 1.7 0 0 0 12 1.6z" />
    <path d="M9.1 20.5h5.8a2.9 2.5 0 0 1-5.8 0z" />
  </svg>;
}
