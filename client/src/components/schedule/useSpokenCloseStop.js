import { useCallback, useEffect, useState } from 'react';
import { currentStopOf, groupServicesIntoStops } from '../../pages/tech/routeStops';
import { etDateString } from '../../lib/timezone';
import { useCloseStopVoiceCommand } from '../tech/wavesVoiceCommands';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';

function stopOnSite(services, staffId) {
  const mine = services.filter((service) => String(service.technicianId ?? '') === String(staffId));
  return currentStopOf(groupServicesIntoStops(mine))?.services.find((service) => service.status === 'on_site');
}

// "Close stop", spoken: opens the closeout of the stop the signed-in person is at, once today is on screen. Nothing is sent.
export default function useSpokenCloseStop({ data, loading, error, staffId, setViewMode, setDate, onClose }) {
  const [asked, setAsked] = useState(false);
  useCloseStopVoiceCommand(useCallback(() => setAsked(true), []));
  useEffect(() => {
    if (!asked) return;
    if (error) { setAsked(false); return; }
    if (loading || !data || !staffId) return;
    if (String(data.date).slice(0, 10) !== etDateString()) { setViewMode('day'); setDate(etDateString()); return; }
    setAsked(false);
    const service = stopOnSite(data.services || [], staffId);
    if (service) onClose(service);
    else showScheduleSaveNotice('No stop is on site.');
  }, [asked, data, loading, error, staffId, setViewMode, setDate, onClose]);
}
