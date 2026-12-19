import { useEffect, useRef, useState } from 'react';
import { Link, matchPath, Outlet, useLocation, useNavigate } from 'react-router-dom';
import AddToHomeScreenHint from './AddToHomeScreenHint';
import { useTechNavigationLock } from './TechNavigationLock';
import { useTechBasePath } from './techBasePath';
import TechEmergencySosDrawer from './TechEmergencySosDrawer';
import TechMixCalcDrawer from './TechMixCalcDrawer';
import TechWalkupQrDrawer from './TechWalkupQrDrawer';
import { WAVES_VOICE_EVENT } from './wavesVoiceCommands';
import './tech-field.css';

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
  const [qrOpen, setQrOpen] = useState(false);
  // The page scrolls in the admin main area (.admin-main), which stays mounted
  // across child routes. AdminLayoutV2 snaps it to the top when the path
  // changes; opening or closing a visit changes only ?visit=, so reset then
  // too (Codex #5573 r15).
  const rootRef = useRef(null);
  const visitKey = new URLSearchParams(search).get('visit');
  useEffect(() => { rootRef.current?.closest('.admin-main')?.scrollTo?.({ top: 0, behavior: 'instant' }); }, [pathname, visitKey]);
  const { navigationBusy, setNavigationBusy } = useTechNavigationLock();
  useEffect(() => {
    const onVoiceCommand = (ev) => {
      const cmd = ev?.detail?.command;
      if (cmd === 'need_office_help') {
        setSosOpen(true);
      } else if ((cmd === 'close_stop' || cmd === 'what_did_we_promise') && !navigationBusy) {
        const suffix = visitKey ? `?visit=${encodeURIComponent(visitKey)}` : '';
        navigate(`${base}${suffix}`);
      }
    };
    window.addEventListener(WAVES_VOICE_EVENT, onVoiceCommand);
    return () => window.removeEventListener(WAVES_VOICE_EVENT, onVoiceCommand);
  }, [base, navigate, navigationBusy, visitKey]);
  const documentsRoute = Boolean(matchPath(`${base}/documents`, pathname));
  const todayRoute = Boolean(matchPath(base, pathname));
  const moreRoute = Boolean(matchPath(`${base}/more`, pathname));
  const visit = new URLSearchParams(search).get('visit');
  const visitSearch = visit ? `?visit=${encodeURIComponent(visit)}` : '';
  const legacyTool = ['protocols', 'lawn-diagnostic', 'social-post'].map(tool => `${base}/${tool}`).some(path => matchPath(path, pathname));
  const section = moreRoute || documentsRoute ? 'more'
    : todayRoute ? 'today' : 'tools';
  return (
    <div className="tech-field" ref={rootRef}>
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
          <button type="button" className="tf-pill-btn tf-pill-qr" onClick={() => setQrOpen(true)}>Quote QR</button>
          <button type="button" className="tf-pill-btn" onClick={() => setMixOpen(true)}>Mix</button>
          <button type="button" className="tf-pill-btn tf-pill-sos" onClick={() => setSosOpen(true)}>SOS</button>
        </div>
      </div>
      <div className="tf-main">
        <AddToHomeScreenHint />
        {visit && !todayRoute && <Link className="tf-button" to={`${base}${visitSearch}`} onClick={(event) => { if (navigationBusy) event.preventDefault(); }}>Return to visit</Link>}
        <div className={legacyTool ? 'tf-existing' : undefined}>
          {documentsRoute && !documentsAvailable
            ? <p>Staff documents are unavailable.</p>
            : <Outlet context={{ techRole, staffProfile, documentsAvailable, setNavigationBusy }} />}
        </div>
      </div>
      <TechWalkupQrDrawer open={qrOpen} onClose={() => setQrOpen(false)} staffProfile={staffProfile} />
      <TechMixCalcDrawer open={mixOpen} onClose={() => setMixOpen(false)} serviceId={visitKey} reporterId={staffProfile?.id || null} />
      <TechEmergencySosDrawer open={sosOpen} onClose={() => setSosOpen(false)} serviceId={visitKey} reporterId={staffProfile?.id || null} />
    </div>
  );
}
