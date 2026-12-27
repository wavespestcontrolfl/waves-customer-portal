// Every QR code we show (owner 2026-12-27): navy on white, the Waves logo in the middle. Always on white, in dark mode too.
// The logo covers 6% of the code; level H still reads with up to 30% of it covered.
import QRCode from 'qrcode';

export const makeWavesQr = (link) => QRCode.toDataURL(link, {
  errorCorrectionLevel: 'H', margin: 4, width: 1040, color: { dark: '#1b2c5b', light: '#ffffff' },
});

export default function WavesQr({ src, label, size = 280 }) {
  return (
    <span className="relative block w-full mx-auto overflow-hidden rounded-[14px]" style={{ maxWidth: size, background: '#ffffff', border: '1px solid var(--border-subtle, #d5e2ec)' }}>
      <img src={src} alt={`QR code: ${label}`} className="block w-full h-auto" />
      <img src="/waves-logo-ui.png" alt="" aria-hidden="true" className="absolute left-1/2 top-1/2 w-[24%] -translate-x-1/2 -translate-y-1/2 rounded-[8px] p-[1%]" style={{ background: '#ffffff' }} />
    </span>
  );
}
