import { useEffect } from 'react';
import { GLASS_COPY, glassSchedQualifier, glassSchedTitle } from '../../lib/estimate-glass-copy';
import { glassSlotIsStale } from '../../lib/estimate-glass-slots';
import { longDayLabel } from '../../lib/estimate-hero-copy';
import { W } from './tokens';

// The first slot a customer can still tap (a stale one renders disabled). Reported to the
// page for the title's "as soon as" date once the list loads; a loaded list with none
// reports null, so the page drops an earlier date.
export function useReportFirstSlot({ data, glass, onFirstSlotDate }) {
  const slots = [...(data?.primary || []), ...(data?.expander || [])];
  const first = (glass ? slots.find((s) => !glassSlotIsStale(s)) : slots[0])?.date || null;
  const loaded = Boolean(data);
  useEffect(() => {
    if (loaded) onFirstSlotDate?.(first);
  }, [loaded, first, onFirstSlotDate]);
  return first;
}

function headingText({ firstSlotDate, cityLabel, glass }) {
  if (!glass) return 'Search by date or time — no calling, no hold music, no back-and-forth';
  // Names the actual date and city (owner 2026-07-06).
  if (firstSlotDate) return `Lock in your spot — openings as soon as ${longDayLabel(firstSlotDate)}${cityLabel ? ` in ${cityLabel}` : ''}`;
  return glassSchedTitle(glassSchedQualifier(null));
}

export default function SlotPickerHeading({ firstSlotDate, cityLabel, glass }) {
  return (
    <>
      <div style={{ fontSize: 14, fontWeight: 600, color: W.textCaption, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
        Schedule your visit
      </div>
      <h2 style={{ fontSize: 24, fontWeight: 500, color: W.blueDeeper, letterSpacing: 0, lineHeight: 1.2, margin: '0 0 8px' }}>
        {headingText({ firstSlotDate, cityLabel, glass })}
      </h2>
      <div className="gc-lead" style={{ fontSize: 14, color: W.textCaption, lineHeight: 1.5, marginBottom: 16 }}>
        {glass
          ? GLASS_COPY.schedExcerpt
          : 'These are the soonest open service windows we can offer. Nearby route days are marked when a tech is already close by.'}
      </div>
    </>
  );
}
