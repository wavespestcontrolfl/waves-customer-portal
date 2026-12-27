// admin-ui-standard: v1
import { useId } from "react";
import { WavesFace } from "../WavesIcons";
import { Badge } from "../ui";

// The WaveGuard tier as one mark, the same everywhere: the logo's shield in the tier's metal, with the Waves face
// on it. Each metal's light edge, dark edge and ink (outline and face) are --waveguard-* in admin-waves.css.
export const WAVEGUARD_TIERS = ["Bronze", "Silver", "Gold", "Platinum"];

const tierNamed = (tier) => WAVEGUARD_TIERS.find((name) => name.toLowerCase() === String(tier || "").trim().toLowerCase());

// A customer's plan wherever a row or card shows it: the shield for a WaveGuard tier, the word for any other plan.
export function TierMark({ tier, size = 24 }) {
  if (!tier) return null;
  const named = tierNamed(tier);
  return named ? <TierShield tier={named} size={size} /> : <Badge tone="neutral">{tier}</Badge>;
}

// A service in the WaveGuard program has no tier, so its shield is Waves blue, never one of the metals.
export function WaveGuardMark({ size = 24 }) {
  return <Shield name="program" label="WaveGuard" size={size} />;
}

export default function TierShield({ tier, size = 34 }) {
  if (!WAVEGUARD_TIERS.includes(tier)) return null;
  return <Shield name={tier.toLowerCase()} label={`WaveGuard ${tier}`} size={size} />;
}

function Shield({ name, label, size }) {
  const gradient = useId();
  const metal = `--waveguard-${name}`;
  return (
    <span role="img" aria-label={label} title={label} className="relative inline-flex shrink-0 items-center justify-center align-middle" style={{ width: size, height: size, color: `var(${metal}-ink)` }}>
      <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className="absolute inset-0">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" style={{ stopColor: `var(${metal}-light)` }} />
            <stop offset="1" style={{ stopColor: `var(${metal}-dark)` }} />
          </linearGradient>
        </defs>
        <path d="M24 2 43 8v15c0 11.5-8 19-19 23C13 42 5 34.5 5 23V8z" fill={`url(#${gradient})`} stroke="currentColor" strokeWidth="2.6" strokeLinejoin="round" />
      </svg>
      <WavesFace size={size * 0.6} style={{ position: "relative", top: -size * 0.03 }} />
    </span>
  );
}
