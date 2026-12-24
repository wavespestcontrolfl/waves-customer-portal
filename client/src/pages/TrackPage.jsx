import Icon from '../components/Icon';
import { COLORS, FONTS } from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { Fragment, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { io } from 'socket.io-client';
import { GoogleMap, useJsApiLoader, Marker } from '@react-google-maps/api';
import { WavesShell, CustomerColumn, PublicStateCard } from '../components/brand';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import AppLinkCards from '../components/crossSell/AppLinkCards';

// A visit text recipient's own tracker token (`vr_` + 48 hex; the holder's is 64 hex): not a socket credential. Mirrors
// server/utils/recipient-track-token.js.
const RECIPIENT_TRACK_TOKEN_RE = /^vr_[a-f0-9]{48}$/;
function isRecipientTrackToken(token) {
  return RECIPIENT_TRACK_TOKEN_RE.test(token || '');
}
import {
  WAVES_SUPPORT_PHONE_DISPLAY,
  WAVES_SUPPORT_PHONE_TEL,
  WAVES_SUPPORT_SMS_TEL,
} from '../constants/business';

const MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Same shape as useDispatchBoard's socketOrigin helper. If API_BASE
// is a relative path, return undefined → io() defaults to same-origin
// (works in production + Vite dev with the /socket.io ws proxy). If
// API_BASE is a full URL, return its origin so the socket handshake
// hits the same backend the HTTP fetches do.
function socketOrigin() {
  if (!API_BASE || API_BASE.startsWith('/')) return undefined;
  try {
    return new URL(API_BASE).origin;
  } catch {
    return undefined;
  }
}

const FONT_BODY = "'Inter', system-ui, sans-serif";
// Values from the shared customer palette (muted was drifted gray-500).
const TRACK_SURFACE = { ...CUSTOMER_SURFACE, surface: '#FFFFFF' };

const TRACK_PRIMARY_CTA = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  minHeight: 48,
  padding: '0 20px',
  background: COLORS.glassNavy,
  color: COLORS.white,
  border: `1px solid ${COLORS.glassNavy}`,
  borderRadius: 8,
  fontFamily: FONTS.ui,
  fontWeight: 700,
  fontSize: 16,
  letterSpacing: 0,
  textDecoration: 'none',
};

const ET_TIMEZONE = 'America/New_York';

function formatClock12(totalMins) {
  const mins = ((totalMins % 1440) + 1440) % 1440;
  const hr24 = Math.floor(mins / 60);
  const min = mins % 60;
  const period = hr24 >= 12 ? 'PM' : 'AM';
  const hr12 = hr24 % 12 || 12;
  return `${hr12}:${String(min).padStart(2, '0')} ${period}`;
}

function formatWallClockWindow(dateStr, timeStr) {
  const [hRaw, mRaw] = String(timeStr || '').split(':');
  const h = Number(hRaw);
  const m = Number(mRaw || 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !Number.isFinite(h) || !Number.isFinite(m)) return '';
  const datePart = new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: ET_TIMEZONE,
  });
  const startMins = h * 60 + m;
  return `${datePart}, ${formatClock12(startMins)}–${formatClock12(startMins + 120)}`;
}

// The arrival window quoted to customers is ALWAYS start + 2 hours (owner
// directive — see server/utils/sms-time-format.js). The API's window.end is
// the internal job-duration block and never renders on customer surfaces.
// Always display in America/New_York regardless of the viewer's device TZ.
function formatWindow(startIso) {
  if (!startIso) return '';
  try {
    const raw = String(startIso).trim();
    const wall = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/.exec(raw);
    if (wall) return formatWallClockWindow(wall[1], wall[2]);
    const s = new Date(raw);
    if (Number.isNaN(s.getTime())) return '';
    const e = new Date(s.getTime() + 120 * 60000);
    const dateFmt = { weekday: 'short', month: 'short', day: 'numeric', timeZone: ET_TIMEZONE };
    const timeFmt = { hour: 'numeric', minute: '2-digit', timeZone: ET_TIMEZONE };
    const datePart = s.toLocaleDateString('en-US', dateFmt);
    const startT = s.toLocaleTimeString('en-US', timeFmt);
    const endT = e.toLocaleTimeString('en-US', timeFmt);
    return `${datePart}, ${startT}–${endT}`;
  } catch {
    return '';
  }
}

// The same start + 2 hours without the day: "Arriving 9:00 AM–11:00 AM".
function formatArrivalHours(startIso) {
  const hours = formatWindow(startIso).split(', ').pop();
  return hours ? `Arriving ${hours}` : 'Later today';
}

function formatCompleteDate(iso) {
  if (!iso) return '';
  try {
    const raw = String(iso).trim();
    const wall = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$/.exec(raw);
    if (wall) return formatVisitDate(wall[1]);
    // completed_at is a real UTC instant; render its ET calendar day so the
    // date matches the visit regardless of the viewer's device timezone.
    return new Date(raw).toLocaleDateString(undefined, {
      weekday: 'long', month: 'long', day: 'numeric', timeZone: ET_TIMEZONE,
    });
  } catch {
    return '';
  }
}

function formatVisitDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return '';
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/New_York',
  });
}

function changeWindow(change) {
  const date = change?.current?.date;
  const start = change?.current?.windowStart;
  return date && start ? formatWindow(`${date}T${start}:00`) : formatVisitDate(date);
}

// Build the property-address lines from the public-track payload. Returns
// the visible lines in order: [line1, line2?, "City, ST Zip"]. Empty
// strings filtered out so a missing line2 just collapses cleanly.
function fullAddressLines(property) {
  if (!property) return [];
  const cityStateZip = [
    property.city,
    [property.state, property.zip].filter(Boolean).join(' '),
  ].filter(Boolean).join(', ');
  return [property.addressLine1, property.addressLine2, cityStateZip].filter(Boolean);
}

function useElapsed(fromIso) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (!fromIso) return;
    const tick = () => {
      const diffMs = Date.now() - new Date(fromIso).getTime();
      if (diffMs < 0) return setText('');
      const mins = Math.floor(diffMs / 60000);
      if (mins < 1) setText('just now');
      else if (mins === 1) setText('1 minute');
      else if (mins < 60) setText(`${mins} minutes`);
      else {
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        setText(rem ? `${hrs}h ${rem}m` : `${hrs}h`);
      }
    };
    tick();
    const id = setInterval(tick, 30 * 1000);
    return () => clearInterval(id);
  }, [fromIso]);
  return text;
}

// ── Helpers (en-route map + ETA) ─────────────────────────────────
function distanceMiles(a, b) {
  if (!a || !b) return null;
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const x = Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.sqrt(x));
}

function statusFromDistance(miles) {
  if (miles == null) return { label: 'On the way', color: COLORS.wavesBlue };
  if (miles < 0.3) return { label: 'Arriving now', color: COLORS.green };
  if (miles < 3) return { label: 'Nearby', color: COLORS.wavesBlue };
  return { label: 'On the way', color: COLORS.wavesBlue };
}

function useLastUpdated(iso) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (!iso) return;
    const tick = () => {
      const sec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
      if (sec < 10) setText('Updated just now');
      else if (sec < 60) setText(`Updated ${sec}s ago`);
      else if (sec < 3600) setText(`Updated ${Math.floor(sec / 60)} min ago`);
      else setText(`Updated ${Math.floor(sec / 3600)}h ago`);
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => clearInterval(id);
  }, [iso]);
  return text;
}

// ── UI primitives ────────────────────────────────────────────────
function Page({ children }) {
  return (
    <WavesShell variant="customer" topBar="solid">
      <CustomerColumn column="flow" data-glass-clear="" style={{ fontFamily: FONT_BODY, color: TRACK_SURFACE.text }}>
        {children}
      </CustomerColumn>
    </WavesShell>
  );
}


function EtaHero({ minutes, techFirst, source }) {
  const isNow = minutes != null && minutes < 1;
  const display = minutes == null ? '—' : isNow ? 'Now' : `${minutes}`;
  const showUnit = !isNow && minutes != null;
  return (
    <div style={{ marginTop: 16 }}>
      <h1 style={{ margin: 0, fontWeight: 400 }}>
        <span style={{ display: 'block', fontSize: 16, color: TRACK_SURFACE.body, marginBottom: 4 }}>
          {techFirst} arrives in
        </span>
        <span style={{
          fontFamily: FONTS.serif,
          fontSize: 64,
          fontWeight: 600, color: TRACK_SURFACE.text,
          lineHeight: 1, letterSpacing: 0,
          display: 'flex', alignItems: 'baseline', gap: 12,
        }}>
          <span>{display}</span>
          {showUnit ? (
            <span style={{
              fontSize: 22, color: TRACK_SURFACE.muted,
              fontFamily: FONTS.body, fontWeight: 600, letterSpacing: 0,
            }}>min</span>
          ) : null}
        </span>
      </h1>
      {source === 'haversine' ? (
        <div style={{ fontSize: 14, color: TRACK_SURFACE.muted, marginTop: 6 }}>
          Estimated based on distance
        </div>
      ) : null}
    </div>
  );
}

function TrackerMap({ tech, property }) {
  const { isLoaded, loadError } = useJsApiLoader({
    id: 'waves-track-map',
    googleMapsApiKey: MAPS_KEY,
  });
  const center = useMemo(() => ({
    lat: (tech.lat + property.lat) / 2,
    lng: (tech.lng + property.lng) / 2,
  }), [tech, property]);

  if (!MAPS_KEY || loadError) {
    return (
      <div data-glass="soft" style={{
        marginTop: 20, height: 200, borderRadius: 8,
        background: TRACK_SURFACE.soft,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: `1px dashed ${TRACK_SURFACE.softBorder}`,
        fontSize: 14, color: TRACK_SURFACE.muted,
        textAlign: 'center', padding: 24,
      }}>
        Live map unavailable.
      </div>
    );
  }

  if (!isLoaded) {
    return <div style={{ marginTop: 20, height: 320, borderRadius: 8, background: TRACK_SURFACE.soft }} />;
  }

  return (
    <div style={{
      borderRadius: 8, overflow: 'hidden', marginTop: 20,
      boxShadow: '0 2px 12px rgba(15, 23, 42, 0.08)',
    }}>
      <GoogleMap
        center={center}
        zoom={12}
        mapContainerStyle={{ width: '100%', height: 320 }}
        options={{
          disableDefaultUI: true, zoomControl: true,
          gestureHandling: 'cooperative', clickableIcons: false,
          styles: [
            { featureType: 'poi', stylers: [{ visibility: 'off' }] },
            { featureType: 'transit', stylers: [{ visibility: 'off' }] },
          ],
        }}
        onLoad={(map) => {
          const bounds = new window.google.maps.LatLngBounds();
          bounds.extend(tech);
          bounds.extend(property);
          map.fitBounds(bounds, 80);
        }}
      >
        <Marker
          position={tech}
          icon={{
            path: window.google.maps.SymbolPath.CIRCLE,
            scale: 11, fillColor: COLORS.wavesBlue, fillOpacity: 1,
            strokeColor: COLORS.white, strokeWeight: 4,
          }}
          title="Your Waves tech"
          zIndex={2}
        />
        <Marker
          position={property}
          icon={{
            path: 'M -10,4 L -10,-4 L 0,-12 L 10,-4 L 10,4 Z',
            scale: 1, fillColor: COLORS.glassNavy, fillOpacity: 1,
            strokeColor: COLORS.white, strokeWeight: 2,
          }}
          title="Your property"
          zIndex={1}
        />
      </GoogleMap>
    </div>
  );
}

function Card({ children, accent }) {
  return (
    <div data-glass="card" style={{
      background: TRACK_SURFACE.surface,
      borderRadius: 8,
      padding: 24,
      boxShadow: 'none',
      border: `1px solid ${TRACK_SURFACE.border}`,
      borderTop: accent ? `3px solid ${accent}` : `1px solid ${TRACK_SURFACE.border}`,
      marginBottom: 16,
    }}>
      {children}
    </div>
  );
}

function FirstVisitNote({ tech, marginTop = 2 }) {
  if (!tech?.isNewTechForCustomer || !tech?.firstName) return null;
  return (
    <div style={{ fontSize: 14, color: TRACK_SURFACE.body, marginTop }}>
      First visit with {tech.firstName}. Glad to care for your home.
    </div>
  );
}

function TechBlock({ tech, size = 'md', showHandoff = false }) {
  const px = size === 'lg' ? 96 : 64;
  if (!tech) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <div style={{
          width: px, height: px, borderRadius: '50%',
      background: TRACK_SURFACE.soft,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: px * 0.5, color: COLORS.wavesBlue,
        }}></div>
        <div style={{ fontSize: 18, fontWeight: 600 }}>Your Waves technician</div>
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
      {tech.photoUrl ? (
        <img
          src={tech.photoUrl}
          alt={tech.firstName || ''}
          referrerPolicy="no-referrer"
          style={{ width: px, height: px, borderRadius: '50%', objectFit: 'cover', border: `2px solid ${TRACK_SURFACE.border}` }}
        />
      ) : (
        <div style={{
          width: px, height: px, borderRadius: '50%',
          background: COLORS.glassNavy, color: COLORS.white,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: px * 0.4, fontWeight: 600,
        }}>
          {(tech.firstName || '?').charAt(0).toUpperCase()}
        </div>
      )}
      <div>
        <div style={{ fontSize: size === 'lg' ? 22 : 18, fontWeight: 600, color: TRACK_SURFACE.text }}>
          {tech.firstName || 'Your technician'}
        </div>
        {showHandoff ? <FirstVisitNote tech={tech} marginTop={2} /> : null}
      </div>
    </div>
  );
}

// Client identity block (owner spec 2026-07-13): the card shows WHO the
// visit is for and WHAT it is — account holder's name, any service-contact
// names under it (tenant / home buyer / property manager), the address,
// and the service. Never email/phone: this tokenized link is texted to
// service contacts too, so contact PII stays off it.
function ClientMeta({ data }) {
  const c = data.customer || {};
  const contactNames = (c.serviceContactNames || []).filter((name) => name && name !== c.name);
  const addrLines = fullAddressLines(data.property);
  const serviceLabel = data.service?.type || null;
  if (!c.name && contactNames.length === 0 && addrLines.length === 0 && !serviceLabel) return null;
  return (
    <div style={{ marginTop: 20, paddingTop: 16, borderTop: `1px solid ${TRACK_SURFACE.border}` }}>
      {c.name ? (
        <div style={{ fontSize: 16, fontWeight: 600, color: TRACK_SURFACE.text }}>{c.name}</div>
      ) : null}
      {contactNames.map((name) => (
        <div key={name} style={{ fontSize: 16, fontWeight: 600, color: TRACK_SURFACE.text }}>{name}</div>
      ))}
      {addrLines.length > 0 ? (
        <div style={{ fontSize: 14, color: TRACK_SURFACE.body, marginTop: 6, lineHeight: 1.5 }}>
          {addrLines.map((line, i) => <div key={i}>{line}</div>)}
        </div>
      ) : null}
      {serviceLabel ? (
        <div style={{ fontSize: 14, marginTop: 6, color: TRACK_SURFACE.body }}>{serviceLabel}</div>
      ) : null}
    </div>
  );
}

// Prep-guide link for the pre-visit cards (Scheduled / EnRoute / OnProperty).
// Renders only when prep was actually sent for this visit — prepToken stays
// null otherwise, so most visits show nothing here.
function PrepLink({ data }) {
  if (!data.prepToken) return null;
  return (
    <a
      href={`/prep/${data.prepToken}`}
      data-glass="soft"
      style={{
        display: 'block', marginTop: 16, padding: '12px 16px',
        border: `1px solid ${TRACK_SURFACE.border}`, borderRadius: 8,
        textAlign: 'center', fontSize: 16, fontWeight: 600,
        color: COLORS.glassNavy, textDecoration: 'none',
      }}
    >
      View prep instructions
    </a>
  );
}

// "N stops before yours" hero + route-dots strip (GATE_STOPS_AWAY) —
// mirrors the portal ServiceTracker treatment. stopsAhead is null unless
// the gate is on and the clamped count is within the display cap, so
// gate-off render is byte-for-byte unchanged. Bare counts only: positions
// and totals, never any other customer's information.
function StopsAheadHero({ stopsAhead, routeProgress, techFirst, vehicleApprox, property }) {
  if (stopsAhead == null) return null;
  const yourStop = routeProgress?.yourStop;
  const totalStops = routeProgress?.totalStops;
  // The truck's MEASURED position from the server — never derived from the
  // clamped count. The strip renders only when the measured position AGREES
  // with the clamped numeral: after a reorder the clamp can hold the numeral
  // at a smaller value, and a strip built from disagreeing figures would
  // fabricate "Now at stop X". The hero numeral still shows on its own.
  const truckStop = routeProgress?.currentStop;
  // While the tech is actively AT a stop, that stop is counted in BOTH
  // stopsAhead (it isn't serviced yet) and currentStop — so the expected
  // gap between yourStop and truckStop is stopsAhead exactly; between
  // stops it's stopsAhead + 1.
  const expectedGap = (routeProgress?.atStop || routeProgress?.headingToStop) ? 0 : 1;
  // One truthful phrase for BOTH the visible caption and the truck dot's
  // accessible label — a screen reader must never hear "Now at" while the
  // caption says "Heading to"/"Finished".
  const truckPhrase = routeProgress?.atStop ? 'Now at' : routeProgress?.headingToStop ? 'Heading to' : 'Finished';
  const stripConsistent = yourStop != null && totalStops != null
    && Number.isFinite(truckStop)
    && (yourStop - truckStop - expectedGap) === stopsAhead;
  const started = stripConsistent && truckStop >= 1;

  const dot = (bg, fg, iconName, size, label) => (
    <div style={{
      width: size, height: size, borderRadius: '50%', background: bg,
      display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
    }} aria-label={label}>
      <Icon name={iconName} size={Math.round(size * 0.55)} style={{ color: fg }} />
    </div>
  );
  const seg = (color) => (
    <div style={{ flex: 1, height: 2, background: color, minWidth: 8 }} />
  );
  const betweenStops = [];
  if (stripConsistent) {
    for (let s = truckStop + 1; s < yourStop; s += 1) betweenStops.push(s);
  }

  return (
    <div style={{ marginTop: 16 }}>
      {stopsAhead > 0 ? (
        <>
          <div style={{ fontSize: 16, color: TRACK_SURFACE.body }}>
            {started ? `${techFirst} is out on the route —` : `${techFirst}'s route today —`}
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginTop: 2 }}>
            <span style={{
              fontFamily: FONTS.display, fontSize: 50, lineHeight: 1,
              color: COLORS.glassNavy, letterSpacing: '0.02em',
            }}>
              {stopsAhead}
            </span>
            <span style={{ fontSize: 18, fontWeight: 600, color: COLORS.glassNavy }}>
              {stopsAhead === 1 ? 'stop before yours' : 'stops before yours'}
            </span>
          </div>
        </>
      ) : (
        <div style={{
          fontFamily: FONTS.display, fontSize: 30, lineHeight: 1.1,
          color: COLORS.glassNavy, letterSpacing: '0.02em',
        }}>
          You&apos;re next
        </div>
      )}

      {stripConsistent && (
        <div style={{ marginTop: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto', maxWidth: '100%', paddingBottom: 2 }}>
            {started && (
              <>
                {dot(COLORS.wavesBlue, COLORS.white, 'check', 22, 'Completed stops')}
                {seg(COLORS.wavesBlue)}
              </>
            )}
            {dot(COLORS.glassNavy, COLORS.white, 'truck', 28, started ? `${truckPhrase} stop ${truckStop}` : 'Route starting soon')}
            {betweenStops.map((s) => (
              <Fragment key={s}>
                {seg(COLORS.grayLight)}
                <div style={{
                  width: 20, height: 20, borderRadius: '50%', flexShrink: 0,
                  border: `1.5px solid ${COLORS.grayLight}`, color: TRACK_SURFACE.muted,
                  fontSize: 14, fontWeight: 700, display: 'flex',
                  alignItems: 'center', justifyContent: 'center',
                }}>
                  {s}
                </div>
              </Fragment>
            ))}
            {seg(COLORS.grayLight)}
            {dot(COLORS.yellow, COLORS.glassNavy, 'home', 28, `Your stop: ${yourStop}`)}
          </div>
          <div style={{
            display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginTop: 8,
            fontSize: 14, color: TRACK_SURFACE.muted,
          }}>
            {/* Three truthful labels: "Now at" only while physically AT a
                stop, "Heading to" while merely driving to it, "Finished"
                between stops. */}
            <span>{started
              ? <>{truckPhrase} <strong style={{ color: COLORS.glassNavy }}>stop {truckStop} of {totalStops}</strong></>
              : 'Route starts soon'}</span>
            <span style={{ fontWeight: 700, color: COLORS.glassNavy }}>You&apos;re stop {yourStop}</span>
          </div>
        </div>
      )}

      {/* Approximate route map: the truck's ~1km-rounded position (server
          rounds — precise coords mid-route would disclose another
          customer's address) + this property. Precise live tracking stays
          an en-route-only feature. */}
      {/* Both points need FINITE lat AND lng — partial geocodes exist and
          a null lng would center the map at longitude 0 / throw in Maps. */}
      {Number.isFinite(vehicleApprox?.lat) && Number.isFinite(vehicleApprox?.lng)
        && Number.isFinite(property?.lat) && Number.isFinite(property?.lng) && (
        <div style={{ marginTop: 14 }}>
          <TrackerMap
            tech={{ lat: vehicleApprox.lat, lng: vehicleApprox.lng }}
            property={{ lat: property.lat, lng: property.lng }}
          />
          <div style={{ fontSize: 14, color: TRACK_SURFACE.muted, marginTop: 6 }}>
            Approximate location — updates as {techFirst} works the route.
          </div>
        </div>
      )}
    </div>
  );
}

// ── State cards ──────────────────────────────────────────────────
function AwaitingScheduleChangeCard({ data }) {
  const change = data.visitChange;
  return (
    <Card accent={COLORS.orange}>
      <div style={{ fontSize: 14, color: COLORS.orange, marginBottom: 12, textTransform: 'uppercase', fontWeight: 600 }}>
        Schedule changed
      </div>
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
        Your {data.service?.type?.toLowerCase() || 'service'} visit needs a new time.
      </h1>
      {change.reason ? (
        <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
          {change.reason}
        </div>
      ) : null}
      <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
        Sign in to Visits, choose this property if needed, and see whether online times are still available. You can also call or text us and our office will help.
      </div>
      {change.action?.kind === 'portal_visits' ? (
        <a
          href={change.action.href}
          data-glass-accent=""
          data-glass-size="primary"
          style={{ ...TRACK_PRIMARY_CTA, width: '100%', marginTop: 20, boxSizing: 'border-box' }}
        >{change.action.label}</a>
      ) : null}
      <OfficeActions />
      <ClientMeta data={data} />
    </Card>
  );
}

function scheduledHeading(data, bookedChange, window) {
  const service = data.service?.type?.toLowerCase() || 'service';
  if (bookedChange) return window ? `Your new ${service} visit is booked for ${window}.` : 'Your visit schedule changed.';
  const greeting = data.customerFirstName ? `Hi ${data.customerFirstName} — ` : '';
  return `${greeting}your ${service} is booked${window ? ` for ${window}` : ''}.`;
}

function ScheduledCard({ data }) {
  if (data.visitChange?.kind === 'pending_rebook') return <PendingRebookCard data={data} />;
  const customerPick = data.visitChange?.kind === 'customer_pick' ? data.visitChange : null;
  if (customerPick?.stage === 'awaiting_customer') return <AwaitingScheduleChangeCard data={data} />;
  const bookedChange = customerPick?.stage === 'booked' ? customerPick : null;
  const techFirst = data.tech?.firstName || 'your tech';
  const window = bookedChange
    ? changeWindow(bookedChange)
    : (formatWindow(data.window?.start) || formatVisitDate(data.window?.date));
  return (
    <Card accent={bookedChange ? COLORS.orange : COLORS.wavesBlue}>
      {bookedChange ? (
        <div style={{ fontSize: 14, color: COLORS.orange, marginBottom: 12, textTransform: 'uppercase', fontWeight: 600 }}>
          Schedule changed
        </div>
      ) : null}
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
        {scheduledHeading(data, bookedChange, window)}
      </h1>
      {bookedChange?.reason ? (
        <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
          {bookedChange.reason}
        </div>
      ) : null}
      <StopsAheadHero
        stopsAhead={data.stopsAhead}
        routeProgress={data.routeProgress}
        techFirst={techFirst}
        vehicleApprox={data.vehicleApprox}
        property={data.property}
      />
      <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
        You'll get a text as soon as {techFirst} is on the way.
      </div>
      <FirstVisitNote tech={data.tech} marginTop={8} />
      <ClientMeta data={data} />
      <PrepLink data={data} />
    </Card>
  );
}

function OfficeActions() {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 20 }}>
      <a href={WAVES_SUPPORT_PHONE_TEL} data-glass-accent="" style={TRACK_PRIMARY_CTA}>Call Waves</a>
      <a href={WAVES_SUPPORT_SMS_TEL} data-glass="chip" style={{ ...TRACK_PRIMARY_CTA, background: TRACK_SURFACE.surface, color: COLORS.glassNavy }}>Text Waves</a>
    </div>
  );
}

function PendingRebookCard({ data }) {
  return (
    <Card accent={COLORS.orange}>
      <div style={{ fontSize: 14, color: COLORS.orange, marginBottom: 12, textTransform: 'uppercase', fontWeight: 600 }}>
        Schedule changed
      </div>
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
        We're finding you a new time for your {data.service?.type?.toLowerCase() || 'service'} visit.
      </h1>
      <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
        This visit needs a new time. Call or text Waves for scheduling help.
      </div>
      <OfficeActions />
      <ClientMeta data={data} />
    </Card>
  );
}

function EnRouteCard({ data }) {
  const techFirst = data.tech?.firstName || 'Your technician';
  const v = data.vehicle;
  // Guard BOTH axes (partial geocodes exist): a null lng produced a NaN
  // distance and threw in the map's bounds.extend. Matches StopsAheadHero.
  const property = Number.isFinite(data.property?.lat) && Number.isFinite(data.property?.lng)
    ? { lat: data.property.lat, lng: data.property.lng }
    : null;
  const techCoords = Number.isFinite(v?.lat) && Number.isFinite(v?.lng) ? { lat: v.lat, lng: v.lng } : null;

  const miles = techCoords && property ? distanceMiles(techCoords, property) : null;
  const status = statusFromDistance(miles);
  const lastUpdated = useLastUpdated(v?.lastReportedAt);

  return (
    <>
      <Card accent={status.color}>
        {/* Distance-derived progress as plain text (no chip) — the only
            textual signal when the ETA provider returns nothing. */}
        <div style={{ fontSize: 14, fontWeight: 600, color: status.color }}>{status.label}</div>
        <EtaHero minutes={v?.etaMinutes} techFirst={techFirst} source={v?.etaSource} />

        {techCoords && property ? (
          <>
            <TrackerMap tech={techCoords} property={property} />
            {lastUpdated ? (
              <div style={{
                fontSize: 14, color: TRACK_SURFACE.muted,
                marginTop: 10, textAlign: 'right',
              }}>
                {lastUpdated}{v?.stale ? ' · GPS reconnecting' : ''}
              </div>
            ) : null}
          </>
        ) : (
          <div data-glass="soft" style={{
            marginTop: 20, padding: 14, background: TRACK_SURFACE.soft,
            borderRadius: 8, fontSize: 14, color: TRACK_SURFACE.body,
          }}>
            {techFirst} is on the way. We'll update once GPS reconnects.
          </div>
        )}

        <div style={{
          marginTop: 24, paddingTop: 20,
          borderTop: `1px solid ${TRACK_SURFACE.border}`,
        }}>
          <TechBlock tech={data.tech} size="lg" showHandoff />
        </div>

        <ClientMeta data={data} />
        <PrepLink data={data} />

        <a
          href={WAVES_SUPPORT_SMS_TEL}
          data-glass-accent=""
          data-glass-size="primary"
          style={{ ...TRACK_PRIMARY_CTA, width: '100%', marginTop: 20, boxSizing: 'border-box' }}
        >
          TEXT {techFirst.toUpperCase()}
        </a>
        </Card>
    </>
  );
}

function OnPropertyCard({ data }) {
  const techFirst = data.tech?.firstName || 'Your technician';
  const elapsed = useElapsed(data.arrivedAt);
  return (
    <Card accent={COLORS.green}>
      <TechBlock tech={data.tech} size="lg" showHandoff />
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: '20px 0 0' }}>
        {techFirst} is servicing your property.
      </h1>
      {elapsed ? (
        <div style={{ fontSize: 14, color: TRACK_SURFACE.body, marginTop: 10 }}>
          On site for {elapsed}.
        </div>
      ) : null}
      <ClientMeta data={data} />
      <PrepLink data={data} />
    </Card>
  );
}

// A visit text recipient's link (scope 'visit_recipient', GATE_CALL_GIVEN_VISIT_TEXTS): the visit is over and that is
// all it says. The server sends no summary, report, invoice, review or offer data to this link.
function RecipientCompleteCard({ data }) {
  return (
    <Card accent={COLORS.green}>
      <TechBlock tech={data.tech} size="lg" />
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: '20px 0 0' }}>
        {data.service?.type ? `The ${data.service.type.toLowerCase()} visit is complete.` : 'The visit is complete.'}
      </h1>
    </Card>
  );
}

function CompleteCard({ data }) {
  if (data.scope === 'visit_recipient') return <RecipientCompleteCard data={data} />;
  const { summary = {} } = data;
  const photos = Array.isArray(summary.photos) ? summary.photos.slice(0, 6) : [];
  return (
    <>
      <Card accent={COLORS.green}>
        <TechBlock tech={data.tech} size="lg" />
        <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: '20px 0 0' }}>
          Thanks for choosing Waves
          {data.customerFirstName ? `, ${data.customerFirstName}` : ''}.
        </h1>
        <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 8 }}>
          {data.service?.type} completed{summary.completedAt ? ` on ${formatCompleteDate(summary.completedAt)}` : ''}.
        </div>

        {photos.length > 0 ? (
          <div style={{ marginTop: 20, display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 8 }}>
            {photos.map((url, i) => (
              <img
                key={i}
                src={url}
                alt={`Service photo ${i + 1}`}
                style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: 8 }}
              />
            ))}
          </div>
        ) : null}
      </Card>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {summary.serviceReportToken ? (
          <a
            href={`/report/${summary.serviceReportToken}`}
            data-glass-accent=""
            style={{
              display: 'block', padding: '16px 20px', background: COLORS.glassNavy, color: COLORS.white,
              textAlign: 'center', borderRadius: 8, fontWeight: 600, fontSize: 16,
              textDecoration: 'none',
            }}
          >View service report</a>
        ) : null}
        {summary.reviewUrl ? (
          <a
            // The /go redirect exists only on Express — when the SPA is built
            // with a full VITE_API_URL (split-origin, same config
            // socketOrigin() honors), a root-relative /api href would 404 on
            // the SPA origin instead of recording the click (#3286 fold).
            href={summary.reviewUrl.startsWith('/api/') ? summary.reviewUrl.replace(/^\/api/, API_BASE) : summary.reviewUrl}
            data-glass-accent={summary.serviceReportToken ? undefined : ''}
            data-glass={summary.serviceReportToken ? 'chip' : undefined}
            style={summary.serviceReportToken ? {
              display: 'block', padding: '14px 20px', background: TRACK_SURFACE.surface, color: TRACK_SURFACE.text,
              textAlign: 'center', borderRadius: 8, fontWeight: 600, fontSize: 16,
              textDecoration: 'none', border: `1px solid ${TRACK_SURFACE.border}`,
            } : {
              display: 'block', padding: '16px 20px', background: COLORS.glassNavy, color: COLORS.white,
              textAlign: 'center', borderRadius: 8, fontWeight: 600, fontSize: 16,
              textDecoration: 'none',
            }}
          >Leave us a Google review</a>
        ) : null}
        {summary.invoiceToken ? (
          <a
            href={`/pay/${summary.invoiceToken}`}
            data-glass="chip"
            style={{
              display: 'block', padding: '14px 20px', background: TRACK_SURFACE.surface, color: TRACK_SURFACE.text,
              textAlign: 'center', borderRadius: 8, fontWeight: 600, fontSize: 16,
              textDecoration: 'none', border: `1px solid ${TRACK_SURFACE.border}`,
            }}
          >View invoice</a>
        ) : null}
      </div>

      <TrackOfferCards data={data} />
    </>
  );
}

// Add-a-service + referral cards (GATE_DOC_CROSS_SELL, owner 2026-11-21), on
// a completed visit. Each card only opens the Waves app; nothing on the
// tracker acts. The server decides when they show; absent keys render
// nothing.
const trackOfferCardStyle = {
  background: TRACK_SURFACE.surface,
  borderRadius: 8,
  padding: 24,
  border: `1px solid ${TRACK_SURFACE.border}`,
  textAlign: 'center',
  marginTop: 16,
};
const trackOfferStyles = {
  heading: { fontSize: 20, fontWeight: 600, lineHeight: 1.35, margin: '0 0 8px', color: TRACK_SURFACE.text },
  price: { fontSize: 16, fontWeight: 600, margin: '0 0 8px', color: TRACK_SURFACE.text },
  copy: { fontSize: 16, lineHeight: 1.5, margin: '0 0 14px', color: TRACK_SURFACE.body },
  button: {
    display: 'inline-block', padding: '14px 20px', background: COLORS.glassNavy, color: COLORS.white,
    borderRadius: 8, fontWeight: 600, fontSize: 16, textDecoration: 'none',
  },
};

function TrackOfferCards({ data }) {
  return <AppLinkCards offer={data?.crossSell} referral={data?.referral} style={trackOfferCardStyle} styles={trackOfferStyles} />;
}

// One customer's homes back to back that day (GATE_FIRST_STOP_RUN_TEXT): the one on-the-way text links here, so the
// page lists every home, in order. The server decides when; an absent key renders nothing.
const RUN_HOME_STATE = { en_route: 'On the way', on_property: 'Here now', complete: 'Done' };

function RunHomesCard({ homes, afterButtons }) {
  if (!Array.isArray(homes) || homes.length < 2) return null;
  return (
    <div style={{ marginTop: afterButtons ? 16 : 0 }}><Card>
      <h2 style={{ fontSize: 18, fontWeight: 600, lineHeight: 1.3, margin: 0, color: TRACK_SURFACE.text }}>Your homes today</h2>
      <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0 }}>
        {homes.map((home, i) => (
          <li key={i} style={{ padding: '12px 0', borderTop: i ? `1px solid ${TRACK_SURFACE.border}` : 'none' }}>
            {home.address ? <div style={{ fontSize: 16, fontWeight: 600, color: TRACK_SURFACE.text }}>{home.address}</div> : null}
            {home.service ? <div style={{ fontSize: 14, color: TRACK_SURFACE.body, marginTop: 4 }}>{home.service}</div> : null}
            <div style={{ fontSize: 14, color: TRACK_SURFACE.body, marginTop: 4 }}>
              {RUN_HOME_STATE[home.state] || formatArrivalHours(home.windowStart)}
            </div>
          </li>
        ))}
      </ul>
    </Card></div>
  );
}

function CancelledCard({ data }) {
  const when = formatVisitDate(data.window?.date) || (data.window?.start ? formatCompleteDate(data.window.start) : null);
  const reason = data.cancellation?.reason || null;
  return (
    <Card accent={COLORS.red}>
      <div style={{ fontSize: 14, color: COLORS.red, marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0, fontWeight: 600 }}>
        Cancelled
      </div>
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
        Your {data.service?.type?.toLowerCase() || 'service'}{when ? ` on ${when}` : ''} was cancelled.
      </h1>
      {reason ? (
        <div style={{ fontSize: 14, color: TRACK_SURFACE.body, marginTop: 12 }}>
          <span style={{ color: TRACK_SURFACE.muted }}>Reason: </span>{reason}
        </div>
      ) : null}
      <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
        Call or text us and our office will help with the next step.
      </div>
      <OfficeActions />
    </Card>
  );
}

function NoShowCard({ data }) {
  const when = formatVisitDate(data.window?.date) || (data.window?.start ? formatCompleteDate(data.window.start) : null);
  return (
    <Card accent={COLORS.orange}>
      <div style={{ fontSize: 14, color: COLORS.orange, marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0, fontWeight: 600 }}>
        Missed visit
      </div>
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
        We missed you{data.customerFirstName ? `, ${data.customerFirstName}` : ''}.
      </h1>
      <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
        We weren't able to complete your {data.service?.type?.toLowerCase() || 'service'}
        {when ? ` on ${when}` : ' today'}. Call or text us and our office will help find an available time.
      </div>
      <OfficeActions />
    </Card>
  );
}

function SkippedCard({ data }) {
  const nextDate = formatVisitDate(data.visitChange?.nextVisit?.date);
  return (
    <Card accent={COLORS.orange}>
      <div style={{ fontSize: 14, color: COLORS.orange, marginBottom: 12, textTransform: 'uppercase', fontWeight: 600 }}>
        Visit skipped
      </div>
      <h1 style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
        This {data.service?.type?.toLowerCase() || 'service'} visit was skipped.
      </h1>
      <div style={{ fontSize: 16, color: TRACK_SURFACE.body, marginTop: 12, lineHeight: 1.5 }}>
        No service will be performed for this visit, and no make-up visit is being added.
        {nextDate ? ` Your next regular visit is ${nextDate}.` : ''}
      </div>
      <ClientMeta data={data} />
    </Card>
  );
}

function DroppedCard({ data }) {
  return data.visitChange?.kind === 'skipped' ? <SkippedCard data={data} /> : <CancelledCard data={data} />;
}

// ── Loading + error states ───────────────────────────────────────
function SkeletonCard() {
  return (
    <Card>
      <div style={{ height: 12, width: 80, background: TRACK_SURFACE.soft, borderRadius: 4 }} />
      <div style={{ height: 24, width: '80%', background: TRACK_SURFACE.soft, borderRadius: 4, marginTop: 16 }} />
      <div style={{ height: 16, width: '60%', background: TRACK_SURFACE.soft, borderRadius: 4, marginTop: 12 }} />
    </Card>
  );
}

function NotFoundCard() {
  // contact="none": this page's affordance has always been the phone number
  // inside the sentence, not a button. Unifying the three no-CTA 404s
  // (estimate, pay, track) onto the button pair means rewriting that sentence,
  // which is a copy decision for the owner — deferred, see DECISIONS.
  return (
    <PublicStateCard state="not-found" title="Tracking link unavailable" contact="none">
      This tracking link has expired or isn&rsquo;t valid. Call us at{' '}
      <a href={WAVES_SUPPORT_PHONE_TEL} style={{ color: TRACK_SURFACE.text }}>{WAVES_SUPPORT_PHONE_DISPLAY}</a>{' '}
      if you need help with your service.
    </PublicStateCard>
  );
}

function TransientErrorCard({ onRetry }) {
  return (
    <PublicStateCard state="error" title={<>We couldn&rsquo;t load your tracker</>} onRetry={onRetry}>
      Something went wrong on our end — your tracking link is still good.
      Try again in a moment, or call us at{' '}
      <a href={WAVES_SUPPORT_PHONE_TEL} style={{ color: TRACK_SURFACE.text }}>{WAVES_SUPPORT_PHONE_DISPLAY}</a>.
    </PublicStateCard>
  );
}

// ── Main ─────────────────────────────────────────────────────────
export default function TrackPage() {
  useGlassSurface(true);
  useNoIndexMeta();
  usePageTitle('Track Your Visit | Waves Pest Control');

  const { token } = useParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // React reuses this page instance across /track/:token navigations —
  // responses for a previous token must never land in the new token's state.
  const tokenRef = useRef(token);
  // fetchTrack fires concurrently from the 30s en-route poll AND the socket
  // job_update handler. Only the latest-issued request may write state — a
  // pre-transition poll response that resolves AFTER the broadcast-triggered
  // refetch would otherwise revert a completed visit to "arrives in N min"
  // until the next tick (F-037).
  const fetchSeqRef = useRef(0);
  // The token whose page view has already been reported. The view POST goes
  // out once per token, on the first successful load — never on the 30s poll
  // or a socket-triggered refetch (the GET itself is read-only by contract).
  const viewSentRef = useRef(null);

  // Refetch the public track endpoint. Used both for the initial mount
  // and as the wake-up handler when a customer:job_update broadcast
  // lands on the socket. The broadcast payload is intentionally narrow
  // (PII boundary in services/job-status.js — job_id, status, eta,
  // tech_id, tech_first_name, updated_at) and the page renders a much
  // richer state object (window, property, vehicle, summary,
  // cancellation, etc.). Refetching gives us the full state without
  // having to merge a narrow payload into a rich UI.
  const fetchTrack = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const stale = () => tokenRef.current !== token || fetchSeqRef.current !== seq;
    const encodedToken = encodeURIComponent(token || '');
    try {
      const r = await fetch(`${API_BASE}/public/track/${encodedToken}`);
      if (stale()) return; // superseded by a newer request or a token change
      if (r.status === 404) {
        setNotFound(true);
        return;
      }
      // Non-OK bodies (500s, expired-token JSON errors) must never become
      // tracker state — that blanked the page and could clobber a live
      // en-route render. Only accept payloads with a recognized state.
      if (!r.ok) return;
      const body = await r.json();
      if (stale()) return;
      if (body?.state) {
        setData(body);
        if (viewSentRef.current !== token) {
          viewSentRef.current = token;
          // Fire-and-forget: a failed view report must never touch the page.
          try {
            fetch(`${API_BASE}/public/track/${encodedToken}/view`, { method: 'POST', keepalive: true }).catch(() => {});
          } catch { /* ignore */ }
        }
        // The GET is read-only by contract: stopsAheadPending means the
        // clamp floor isn't durable yet. Ack through the explicit POST
        // write path and render from ITS response — a number never shows
        // before it is persisted. (The approximate map fills in on the
        // next poll, once the floor is durable.)
        if (body.stopsAheadPending) {
          try {
            const ackRes = await fetch(`${API_BASE}/public/track/${encodedToken}/stops-ahead`, { method: 'POST' });
            if (stale() || !ackRes.ok) return;
            const ack = await ackRes.json();
            if (stale()) return;
            if (ack && ack.stopsAhead != null) {
              setData((cur) => (cur
                ? { ...cur, stopsAhead: ack.stopsAhead, routeProgress: ack.routeProgress, stopsAheadPending: false }
                : cur));
            }
          } catch {
            // Stay in the generic state; the next poll retries the ack.
          }
        }
      }
    } catch {
      // Don't clobber an existing render on a transient network blip;
      // the next broadcast (or page refresh) will recover.
    }
  }, [token]);

  // Initial fetch on mount and on every token change — the previous
  // token's data/notFound must not render (or suppress the retry card)
  // under the new URL.
  useEffect(() => {
    let cancelled = false;
    tokenRef.current = token;
    setData(null);
    setNotFound(false);
    setLoading(true);
    (async () => {
      await fetchTrack();
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [token, fetchTrack]);

  // Live socket subscription. Authenticates with the public track
  // token (PR adding socket auth's trackToken path); server resolves
  // it to a customer_id and joins the socket to customer:<id>.
  // Receives customer:job_update broadcasts whenever any job belonging
  // to this customer transitions; we just refetch on each.
  //
  // Filtering by job_id on the client is possible (the broadcast
  // payload carries job_id) but in practice a customer rarely has
  // multiple active jobs, and a spurious refetch is cheap. Skip the
  // filter for v1.
  //
  // Best-effort: if the socket can't connect (network issue, server
  // restart, etc.), the user still gets the initial fetch's data and
  // a refresh restores live updates. We don't surface socket errors
  // to the UI.
  //
  // Never for a visit text recipient's link: the socket joins the HOLDER's customer room and a recipient's token is not a socket
  // credential. Its token has its own shape (`vr_` + 48 hex), so the page decides from the URL alone, at mount, before anything is
  // fetched; the server's socket auth refuses that shape too. Recipients refresh by poll.
  useEffect(() => {
    if (!token || notFound || isRecipientTrackToken(token)) return undefined;
    const origin = socketOrigin();
    const socket = origin
      ? io(origin, { auth: { trackToken: token }, transports: ['websocket', 'polling'], reconnection: true })
      : io({ auth: { trackToken: token }, transports: ['websocket', 'polling'], reconnection: true });

    function handleJobUpdate() {
      fetchTrack();
    }
    socket.on('customer:job_update', handleJobUpdate);

    return () => {
      socket.off('customer:job_update', handleJobUpdate);
      socket.disconnect();
    };
  }, [token, notFound, fetchTrack]);

  // Server-driven polling cadence. While en-route the response sets
  // pollIntervalSeconds=30 so we refresh vehicle coords + ETA between
  // the larger socket-driven state transitions; every other state
  // returns 0, which disables the interval entirely.
  useEffect(() => {
    const sec = data?.meta?.pollIntervalSeconds || 0;
    if (!sec || notFound) return undefined;
    const id = setInterval(fetchTrack, sec * 1000);
    return () => clearInterval(id);
  }, [data?.meta?.pollIntervalSeconds, fetchTrack, notFound]);

  if (loading) return <Page><SkeletonCard /></Page>;
  if (notFound) return <Page><NotFoundCard /></Page>;
  if (!data) {
    // No 404 and no data: either a transient failure (retryable) or an
    // unrecognized payload — only a real 404 earns the "expired" card.
    return (
      <Page>
        <TransientErrorCard
          onRetry={async () => {
            setLoading(true);
            await fetchTrack();
            setLoading(false);
          }}
        />
      </Page>
    );
  }

  return (
    <Page>
      {data.state === 'scheduled' ? <ScheduledCard data={data} /> : null}
      {data.state === 'en_route' ? <EnRouteCard data={data} /> : null}
      {data.state === 'on_property' ? <OnPropertyCard data={data} /> : null}
      {data.state === 'complete' ? <CompleteCard data={data} /> : null}
      {data.state === 'cancelled' ? <DroppedCard data={data} /> : null}
      {data.state === 'no_show' ? <NoShowCard data={data} /> : null}
      <RunHomesCard homes={data.runHomes} afterButtons={data.state === 'complete'} />
    </Page>
  );
}
