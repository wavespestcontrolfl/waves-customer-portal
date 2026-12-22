import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, matchPath, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useTechNavigationLock } from './TechNavigationLock';
import { useTechBasePath } from './techBasePath';
import TechEmergencySosDrawer from './TechEmergencySosDrawer';
import TechMixCalcDrawer from './TechMixCalcDrawer';
import { MessageOfficeButton, MessageOfficeSheet, MessageOfficeStatus, useMessageOffice } from './MessageOffice';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { dispatchVoiceCommand, normalizeVoiceCommand, useGlassesVoiceCommands, WAVES_VOICE_COMMANDS, WAVES_VOICE_EVENT } from './wavesVoiceCommands';
import './tech-field.css';

// How long a spoken call for help waits to learn whether Message office is on, before it opens SOS.
const HELP_WAIT_MS = 4000;

const API_BASE = import.meta.env.VITE_API_URL || '/api';

async function fetchVoiceAnswer(kind) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/answers/${encodeURIComponent(kind)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (res.status === 400 && kind === 'promises') return fetchVoiceAnswer('brief');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function useShellVoiceCommands({ base, pathname, visitKey, navigationBusy, navigate, openHelp }) {
  const [voiceCard, setVoiceCard] = useState(null);
  const handleCommand = useCallback((rawCommand, source = 'siriIntent') => {
    const cmd = normalizeVoiceCommand(rawCommand);
    if (!cmd) return;
    if (cmd === 'need_office_help') { openHelp(); return; }
    const spec = WAVES_VOICE_COMMANDS.find((c) => c.id === cmd);
    const answerKind = spec?.answerKind || (cmd === 'what_did_we_promise' ? 'promises' : null);
    if (answerKind) {
      fetchVoiceAnswer(answerKind)
        .then((d) => setVoiceCard({ title: d.title, lines: Array.isArray(d.lines) ? d.lines : [] }))
        .catch(() => setVoiceCard({ title: spec?.label || 'Waves Voice', lines: ['Open Today to check this stop.'] }));
      return;
    }
    if (cmd === 'close_stop') {
      if (!matchPath(base, pathname) && !navigationBusy) {
        navigate(`${base}${visitKey ? `?visit=${encodeURIComponent(visitKey)}` : ''}`);
      }
      if (source !== 'windowEvent') dispatchVoiceCommand('close_stop', source);
    }
  }, [base, navigate, navigationBusy, pathname, openHelp, visitKey]);
  useGlassesVoiceCommands(handleCommand);
  useEffect(() => {
    const onVoiceCommand = (ev) => {
      if (ev?.detail?.command && ev?.detail?.source !== 'shell') handleCommand(ev.detail.command, 'windowEvent');
    };
    window.addEventListener(WAVES_VOICE_EVENT, onVoiceCommand);
    return () => window.removeEventListener(WAVES_VOICE_EVENT, onVoiceCommand);
  }, [handleCommand]);
  return [voiceCard, setVoiceCard];
}

// "Need office help" or "Message office" by voice opens the chat when it is on, and SOS when it is not. Said as the app
// starts, it waits for the answer to that first; with no answer in time it opens SOS.
function useSpokenHelp({ enabled, known, setOpen }, setSosOpen) {
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked) return undefined;
    const open = () => { setAsked(false); (enabled ? setOpen : setSosOpen)(true); };
    if (known) { open(); return undefined; }
    const timer = setTimeout(open, HELP_WAIT_MS);
    return () => clearTimeout(timer);
  }, [asked, enabled, known, setOpen, setSosOpen]);
  return useCallback(() => setAsked(true), []);
}

function VoiceAnswerBanner({ card, onClose }) {
  if (!card) return null;
  return (
    <div role="status" aria-live="polite" className="tf-card" style={{ marginBottom: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <strong>{card.title}</strong>
        <button type="button" className="tf-button" onClick={onClose}>Close</button>
      </div>
      {card.lines.map((line, i) => <p key={i} style={{ margin: '4px 0 0' }}>{line}</p>)}
    </div>
  );
}

// Mounted only after the admin shell verifies the staff profile. Child routes
// consume the outlet context. The workspace sits inside Waves Admin: the admin
// top bar and tab bar are the chrome, and a page-level tab row (Today, Tools,
// More) switches between the workspace's own sections (owner 2026-10-05) alongside
// persistent 1-tap Mix and Emergency SOS field pills (owner 2026-11-28).
export default function TechFieldShell({ staffProfile = null, techRole, documentsAvailable }) {
  const base = useTechBasePath();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [mixOpen, setMixOpen] = useState(false);
  const [sosOpen, setSosOpen] = useState(false);
  // The page scrolls in the admin main area (.admin-main), which stays mounted
  // across child routes. AdminLayoutV2 snaps it to the top when the path
  // changes; opening or closing a visit changes only ?visit=, so reset then
  // too (Codex #5573 r15).
  const rootRef = useRef(null);
  const visitKey = new URLSearchParams(search).get('visit');
  useEffect(() => { rootRef.current?.closest('.admin-main')?.scrollTo?.({ top: 0, behavior: 'instant' }); }, [pathname, visitKey]);
  const { navigationBusy, setNavigationBusy } = useTechNavigationLock();
  const messageOffice = useMessageOffice({ active: techRole === 'technician' });
  const openHelp = useSpokenHelp(messageOffice, setSosOpen);
  const [voiceCard, setVoiceCard] = useShellVoiceCommands({ base, pathname, visitKey, navigationBusy, navigate, openHelp });
  const documentsRoute = Boolean(matchPath(`${base}/documents`, pathname));
  const todayRoute = Boolean(matchPath(base, pathname));
  const toolsRoute = Boolean(matchPath(`${base}/tools`, pathname));
  const moreRoute = Boolean(matchPath(`${base}/more`, pathname));
  const visit = new URLSearchParams(search).get('visit');
  const visitSearch = visit ? `?visit=${encodeURIComponent(visit)}` : '';
  const legacyTool = ['protocols', 'lawn-diagnostic', 'social-post'].map(tool => `${base}/${tool}`).some(path => matchPath(path, pathname));
  const section = moreRoute || documentsRoute ? 'more'
    : todayRoute ? 'today' : 'tools';
  return (
    <div className="tech-field" ref={rootRef}>
      <MessageOfficeButton chat={messageOffice} />
      <div className="tf-top-strip">
        <nav className="tf-tabs" aria-label="Field sections">
          {[
            { id: 'today', to: base, label: 'Today' },
            { id: 'tools', to: `${base}/tools`, label: 'Tools' },
            { id: 'more', to: `${base}/more`, label: 'More' },
          ].map(({ id, to, label }) => (
            <Link key={id} to={`${to}${visitSearch}`} aria-current={section === id ? 'page' : undefined} aria-disabled={navigationBusy} onClick={(event) => { if (navigationBusy) event.preventDefault(); }}>
              {label}
            </Link>
          ))}
        </nav>
        <div className="tf-quick-pills" aria-label="Field quick tools">
          <button type="button" className="tf-pill-btn" onClick={() => setMixOpen(true)}>Mix</button>
          <button type="button" className="tf-pill-btn tf-pill-sos" onClick={() => setSosOpen(true)}>SOS</button>
        </div>
      </div>
      <div className="tf-main">
        <VoiceAnswerBanner card={voiceCard} onClose={() => setVoiceCard(null)} />
        <MessageOfficeStatus chat={messageOffice} />
        {visit && !todayRoute && <Link className="tf-button tf-return-visit" data-tools={toolsRoute} to={`${base}${visitSearch}`} onClick={(event) => { if (navigationBusy) event.preventDefault(); }}>Return to visit</Link>}
        <div className={legacyTool ? 'tf-existing' : undefined}>
          {documentsRoute && !documentsAvailable
            ? <p>Staff documents are unavailable.</p>
            : <Outlet context={{ techRole, staffProfile, documentsAvailable, setNavigationBusy }} />}
        </div>
      </div>
      <MessageOfficeSheet chat={messageOffice} stopKey={visitKey} />
      <TechMixCalcDrawer open={mixOpen} onClose={() => setMixOpen(false)} serviceId={visitKey} reporterId={staffProfile?.id || null} />
      <TechEmergencySosDrawer open={sosOpen} onClose={() => setSosOpen(false)} serviceId={visitKey} reporterId={staffProfile?.id || null} />
    </div>
  );
}
