// admin-ui-standard: v1
// A technician's photo in the ring of their color, on the Board's map and in its rows. Their initials stand in for one that is missing.
import { useState } from 'react';

const FRAME = 'box-border size-10 shrink-0 rounded-full border-[3px] border-solid bg-white';

export default function TechPhoto({ tech, color }) {
  const [broken, setBroken] = useState(null);
  const url = tech.avatar_url;
  // Their name always stands beside or under it, so the photo itself says nothing more.
  if (url && url !== broken) return <img src={url} alt="" draggable={false} onError={() => setBroken(url)} className={`${FRAME} object-cover`} style={{ borderColor: color }} />;
  const initials = String(tech.name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word.charAt(0).toUpperCase()).join('');
  return <span aria-hidden="true" className={`${FRAME} grid place-items-center text-14 font-semibold text-zinc-900`} style={{ borderColor: color }}>{initials}</span>;
}
