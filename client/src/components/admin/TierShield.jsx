// admin-ui-standard: v1
import { useId } from "react";
import { WavesFace } from "../WavesIcons";

// The WaveGuard tier as one mark, the same everywhere: the logo's shield in the tier's metal, with the Waves face
// on it. Each metal is its light edge, its dark edge, and the ink for the outline and the face.
const METALS = {
  Bronze: ["#E3A26B", "#A5602A", "#4A2508"],
  Silver: ["#F1F4F7", "#A9B2BD", "#2B3A4F"],
  Gold: ["#FFE27A", "#DFA512", "#4A3300"],
  Platinum: ["#E3F4FF", "#6FB4DE", "#0B2F4F"],
};

export const WAVEGUARD_TIERS = Object.keys(METALS);

export default function TierShield({ tier, size = 34 }) {
  const gradient = useId();
  const metal = METALS[tier];
  if (!metal) return null;
  const [light, dark, ink] = metal;
  return (
    <span role="img" aria-label={`WaveGuard ${tier}`} title={`WaveGuard ${tier}`} className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className="absolute inset-0">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor={light} />
            <stop offset="1" stopColor={dark} />
          </linearGradient>
        </defs>
        <path d="M24 2 43 8v15c0 11.5-8 19-19 23C13 42 5 34.5 5 23V8z" fill={`url(#${gradient})`} stroke={ink} strokeWidth="2.6" strokeLinejoin="round" />
      </svg>
      <WavesFace size={size * 0.6} style={{ position: "relative", top: -size * 0.03, color: ink }} />
    </span>
  );
}
