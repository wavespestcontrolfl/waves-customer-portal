// The Google review code in the Waves look (owner 2026-12-23): navy on white, the Waves logo in the middle. Always on white, in dark mode too.
// The logo covers 6% of the code; level H still reads with up to 30% of it covered.
import QRCode from 'qrcode';

export const makeWavesQr = (link) => QRCode.toDataURL(link, {
  errorCorrectionLevel: 'H', margin: 4, width: 1040, color: { dark: '#1b2c5b', light: '#ffffff' },
});

export default function WavesQr({ src, label, size, className = '' }) {
  return (
    <span className={`relative block w-full mx-auto overflow-hidden rounded-[14px] ${className}`} style={{ maxWidth: size, background: '#ffffff' }}>
      <img src={src} alt={`QR code: ${label}`} width={size} height={size} className="block w-full h-auto" />
      <img src="/waves-logo-ui.png" alt="" aria-hidden="true" className="absolute left-1/2 top-1/2 w-[24%] -translate-x-1/2 -translate-y-1/2 rounded-[8px] p-[1%]" style={{ background: '#ffffff' }} />
    </span>
  );
}
