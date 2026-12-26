import { useEffect, useState } from 'react';
import api from '../../utils/api';

// The Celsius count with the window the stats route says it counted
// (celsiusWindow). Only the rolling window names itself.
export function weedTreatmentsLine(stats) {
  if (stats?.celsiusApplicationsThisYear == null) return null;
  const count = stats.celsiusApplicationsThisYear;
  const noun = `weed treatment${count === 1 ? '' : 's'}`;
  return `${count} ${noun}${stats.celsiusWindow === 'rolling365' ? ' in the last 12 months' : ''}`;
}

export function WeedTreatments() {
  const [line, setLine] = useState(null);
  useEffect(() => {
    let live = true;
    api.getServiceStats().then((stats) => { if (live) setLine(weedTreatmentsLine(stats)); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return line ? <div style={{ marginTop: 12, fontSize: 16, color: '#475569' }}>{line}</div> : null;
}
