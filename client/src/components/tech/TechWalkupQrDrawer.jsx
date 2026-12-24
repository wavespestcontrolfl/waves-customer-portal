// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import QRCode from 'qrcode';
import WavesQr, { makeWavesQr } from '../WavesQr';
import { Share2 } from 'lucide-react';
import { Button, Tab, TabList, TabPanel, Tabs } from '../ui';
import { shareDocumentLink } from '../DocumentActionBar';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { currentReviewCodeUrl } from '../../lib/reviewCode';
import { FindReviewCustomer, ReviewTextCompose, useReviewTextOn } from './ReviewTextPanel';
import QuoteLinkTextScreen, { useQuoteLinkText } from './QuoteLinkTextScreen';
import TechWalkupHandPhoneFlow from './TechWalkupHandPhoneFlow';
import './tech-field.css';

export const WALKUP_PAGE_URL = 'https://www.wavespestcontrol.com/walkup/';
const QR_NAVY = '#1b2c5b'; // --waves-navy in light mode; the code never changes with the theme
const API_BASE = import.meta.env.VITE_API_URL || '/api';
const TECH_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BTN_CLASS = 'flex-1 !px-2 whitespace-nowrap !h-12 !min-h-[48px] !rounded-[10px] text-14 font-semibold';
const TAB_CLASS = 'flex-1 min-h-[48px] !bg-transparent !border-0 !border-b-[3px] border-solid border-transparent aria-selected:!border-[var(--waves-ocean)]';
const GOLD_BTN_CLASS =
  `${BTN_CLASS} !bg-[var(--waves-gold)] !border-[var(--waves-gold-border)] !text-[var(--waves-gold-ink)]`;

export function buildWalkupQrUrl(techId) {
  const params = new URLSearchParams({
    utm_source: 'tech_walkup',
    utm_medium: 'qr',
    utm_campaign: 'onsite',
  });
  const raw = typeof techId === 'string' ? techId.trim() : '';
  if (TECH_UUID_RE.test(raw)) params.set('t', raw.toLowerCase());
  return `${WALKUP_PAGE_URL}?${params.toString()}`;
}

function RouterNavigateBridge({ navRef }) {
  const navigate = useNavigate();
  useEffect(() => {
    navRef.current = navigate;
    return () => { navRef.current = null; };
  }, [navigate, navRef]);
  return null;
}

// One code with its Share button. The customer reads this screen: no credit, pay or staff words on it.
function CodePanel({ label, getUrl, shareTitle, branded = false, children }) {
  const [url, setUrl] = useState('');
  const [qrSrc, setQrSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const [shareNote, setShareNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(getUrl)
      .then(async (link) => {
        // Navy on white in light and dark mode, a 4-module white border, and 4x pixels so it stays sharp on a phone.
        const src = branded ? await makeWavesQr(link) : await QRCode.toDataURL(link, {
          errorCorrectionLevel: 'M', margin: 4, width: 1040, color: { dark: QR_NAVY, light: '#ffffff' },
        });
        if (!cancelled) { setUrl(link); setQrSrc(src); }
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [getUrl, branded]);

  const share = async () => {
    setShareNote('');
    const result = await shareDocumentLink({ url, title: shareTitle });
    if (result === 'copied') setShareNote('Link copied.');
    if (result === 'none') setShareNote('The link could not be shared. Show the code instead.');
  };

  return (
    <div className="space-y-3 pt-3">
      <div className="tf-qr-card rounded-[14px] !p-1">
        {qrSrc && branded && <WavesQr src={qrSrc} label={label} size="min(320px, 42dvh)" />}
        {qrSrc && !branded ? <img src={qrSrc} alt={`QR code: ${label}`} width={320} height={320} className="tf-qr-img !max-w-[min(100%,42dvh)]" /> : null}
        {!qrSrc && !failed && <p role="status" className="tf-qr-error py-36">Making the code…</p>}
        {failed && <p role="alert" className="tf-qr-error">The code did not load. Close this and open it again.</p>}
      </div>
      <p className="text-16 font-semibold text-[var(--text-primary)] text-center m-0">{label}</p>
      {shareNote && <p role="status" className="text-14 text-center m-0">{shareNote}</p>}
      <div className="flex gap-2">
        {children}
        <Button type="button" variant="primary" className={`${GOLD_BTN_CLASS} gap-2`} disabled={!qrSrc} onClick={share}>
          <Share2 size={18} aria-hidden />Share
        </Button>
      </div>
    </div>
  );
}

function useWalkupSetup(open) {
  const [walkupSetup, setWalkupSetup] = useState(null);

  useEffect(() => {
    if (!open || typeof fetch !== 'function') return undefined;
    let cancelled = false;
    const token = getAdminAuthToken();
    fetch(`${API_BASE}/tech/walkup-estimates/setup`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-store',
    })
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .then((d) => { if (!cancelled) setWalkupSetup(d?.enabled === true ? d : { enabled: false }); })
      .catch(() => { if (!cancelled) setWalkupSetup({ enabled: false }); });
    return () => { cancelled = true; };
  }, [open]);

  return walkupSetup;
}

// The code, then (staff only) a customer found by name, then the text to them.
const REVIEW_STEP_TITLES = { find: 'Find a customer', text: 'Text review link' };

function CodesCard({ quoteUrl, canHandPhone, canTextLink, onClose, onHandPhone, onTextLink }) {
  const [tab, setTab] = useState('quote');
  const [step, setStep] = useState('code');
  const [picked, setPicked] = useState(null);
  const canText = useReviewTextOn();
  const showCode = () => setStep('code');
  const title = REVIEW_STEP_TITLES[step] || 'Show a code';
  const getQuoteUrl = useCallback(() => quoteUrl, [quoteUrl]);
  return (
    <div
      className="tf-drawer-backdrop admin-shell-v2 md:!items-center"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="tf-drawer mb-[84px] max-md:!max-h-[calc(100%-84px)] md:mb-0 md:!max-w-[440px] rounded-[14px] bg-[var(--surface-primary)] border border-[var(--border-subtle)] text-[var(--text-primary)]">
        <div className="tf-drawer-head border-b border-[var(--border-subtle)]">
          <strong className="text-16 font-semibold text-[var(--text-primary)]">{title}</strong>
          <Button type="button" variant="ghost" className="min-h-[44px] -mr-3" onClick={onClose}>
            Close
          </Button>
        </div>
        {step !== 'code' && (
          <div className="tf-drawer-body">
            <Button type="button" variant="ghost" className="min-h-[44px] self-start -ml-4" onClick={() => setStep(step === 'text' ? 'find' : 'code')}>Back</Button>
            {step === 'find' && <FindReviewCustomer onPick={(customer) => { setPicked(customer); setStep('text'); }} />}
            {step === 'text' && <ReviewTextCompose visitId={picked.visitId} customerId={picked.customerId} onShowCode={showCode} onDone={onClose} />}
          </div>
        )}
        {step === 'code' && <div className="tf-drawer-body">
          <Tabs value={tab} onValueChange={setTab}>
            <TabList aria-label="Codes">
              <Tab value="quote" className={TAB_CLASS}>Quote</Tab>
              <Tab value="review" className={TAB_CLASS}>Review</Tab>
            </TabList>
            <TabPanel value="quote">
              <CodePanel label="Scan for a quote" getUrl={getQuoteUrl} shareTitle="Get a quote from Waves Pest Control">
                {canHandPhone && (
                  <Button type="button" variant="primary" className={GOLD_BTN_CLASS} onClick={onHandPhone}>Fill in here</Button>
                )}
                {canTextLink && (
                  <Button type="button" variant="primary" className={GOLD_BTN_CLASS} onClick={onTextLink}>Text the link</Button>
                )}
              </CodePanel>
            </TabPanel>
            <TabPanel value="review">
              <CodePanel label="Scan to leave a Google review" getUrl={currentReviewCodeUrl} shareTitle="Leave Waves Pest Control a Google review" branded>
                {canText && <Button type="button" variant="primary" className={GOLD_BTN_CLASS} onClick={() => setStep('find')}>Find a customer</Button>}
              </CodePanel>
            </TabPanel>
          </Tabs>
        </div>}
      </div>
    </div>
  );
}

export default function TechWalkupQrDrawer({ open, onClose, staffProfile = null }) {
  const inRouter = useInRouterContext();
  const navRef = useRef(null);
  const [handPhoneOpen, setHandPhoneOpen] = useState(false);

  const rawId = typeof staffProfile?.id === 'string' ? staffProfile.id.trim() : '';
  const hasValidTechId = TECH_UUID_RE.test(rawId);
  // Only a technician's code names someone. An admin's code credits nobody (owner 2026-12-21).
  const quoteUrl = buildWalkupQrUrl(staffProfile?.role === 'technician' ? rawId : null);
  const walkupSetup = useWalkupSetup(open);
  const linkText = useQuoteLinkText(open);
  const [linkTextOpen, setLinkTextOpen] = useState(false);
  const customerHasPhone = handPhoneOpen || linkTextOpen;

  useLockBodyScroll(open && !customerHasPhone);

  useEffect(() => {
    if (!open || customerHasPhone) return undefined;
    const onKeyDown = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, customerHasPhone, onClose]);

  return (
    <>
      {inRouter && <RouterNavigateBridge navRef={navRef} />}
      {open && !customerHasPhone && (
        <CodesCard
          quoteUrl={quoteUrl}
          canHandPhone={walkupSetup?.enabled === true}
          canTextLink={linkText.enabled}
          onClose={onClose}
          onHandPhone={() => setHandPhoneOpen(true)}
          onTextLink={() => setLinkTextOpen(true)}
        />
      )}
      {open && linkTextOpen && <QuoteLinkTextScreen consentText={linkText.consentText} onClose={() => setLinkTextOpen(false)} />}
      <TechWalkupHandPhoneFlow
        open={handPhoneOpen}
        setup={walkupSetup}
        staffId={hasValidTechId ? rawId.toLowerCase() : ''}
        onClose={() => { setHandPhoneOpen(false); onClose?.(); }}
        onProceedToEstimate={(intakeId) => {
          setHandPhoneOpen(false);
          onClose?.();
          if (navRef.current) navRef.current(`/admin/walkup-estimate/${encodeURIComponent(intakeId)}`, { replace: true });
        }}
      />
    </>
  );
}
