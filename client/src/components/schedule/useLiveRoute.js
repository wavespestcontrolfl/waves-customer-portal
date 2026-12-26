import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { currentStopOf, groupServicesIntoStops } from '../../pages/tech/routeStops';
import { bindStaffSocketTokenExpiry, getAdminAuthToken, subscribeAdminTokenRefresh } from '../../lib/adminAuth';
import { etDateString } from '../../lib/timezone';
import { socketOrigin } from '../../hooks/useCallScreenPop';
import { useGlassesActiveStop } from '../../hooks/useGlassesStopPhotos';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';

// Reads the day again when a visit changes elsewhere: the truck's GPS marks an arrival, or the office moves a stop. The
// message carries ids and status only, and is not read.
function useVisitChanges(enabled, onChange) {
  const [authEpoch, setAuthEpoch] = useState(0);
  useEffect(() => subscribeAdminTokenRefresh(() => setAuthEpoch((n) => n + 1)), []);
  useEffect(() => {
    const token = enabled && getAdminAuthToken();
    if (!token) return undefined;
    const options = { auth: { token }, transports: ['websocket', 'polling'], reconnection: true };
    const origin = socketOrigin();
    const socket = origin ? io(origin, options) : io(options);
    const unbind = bindStaffSocketTokenExpiry(socket, token);
    socket.on('dispatch:job_update', onChange);
    return () => {
      unbind();
      socket.off('dispatch:job_update', onChange);
      socket.disconnect();
    };
  }, [enabled, onChange, authEpoch]);
}

// Today's route while it is on screen: it stays current, and the glasses are told which stop the signed-in person is at.
// Another day says nothing about where they are, so it changes nothing.
export default function useLiveRoute({ data, services, loading, error, saved, staffId, onChange }) {
  const today = Boolean(data) && String(data.date).slice(0, 10) === etDateString();
  useVisitChanges(today && Boolean(staffId), onChange);
  // A phone in the pocket hears nothing, so coming back reads today too. The day the phone saved, or one that did not load,
  // also asks every 30 seconds until Waves answers.
  const waiting = Boolean(saved || error);
  useVisiblePageRefresh(onChange, { enabled: today || waiting, ...(!waiting && { intervalMs: 0 }) });
  const mine = (services || []).filter((service) => String(service.technicianId ?? '') === String(staffId));
  useGlassesActiveStop(currentStopOf(groupServicesIntoStops(mine)), { loading: loading || !today, error, services: mine });
}
