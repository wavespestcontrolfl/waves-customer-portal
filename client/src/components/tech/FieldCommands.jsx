// admin-ui-standard: v1
// On every admin page: a technician's Office button, and the five spoken commands (Siri, the iPhone's Action button, the
// glasses) for whoever is signed in. They only read, open a screen or ask for help (wavesVoiceCommands.js).
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { adminFetch } from '../../utils/admin-fetch';
import { InfoSheet } from '../protocols/SheetRows';
import { MessageOfficeButton, MessageOfficeSheet, useMessageOffice } from './MessageOffice';
import TechEmergencySosDrawer from './TechEmergencySosDrawer';
import { useTechNavigationLock } from './TechNavigationLock';
import { askToCloseStop, normalizeVoiceCommand, useGlassesVoiceCommands, WAVES_VOICE_COMMANDS } from './wavesVoiceCommands';

const SCHEDULE = '/admin/dispatch?tab=schedule';
// How long a spoken call for help waits to learn whether Message office is on, before it opens SOS.
const HELP_WAIT_MS = 4000;

const specOf = (command) => WAVES_VOICE_COMMANDS.find(({ id }) => id === command);

// Before the server knows "promises", the visit's brief answers.
const readAnswer = (kind) => adminFetch(`/tech/answers/${kind}`).catch((err) => {
  if (err.status === 400 && kind === 'promises') return readAnswer('brief');
  throw err;
});

// "Need office help" opens the chat when it is on, and SOS when it is not. Said as the app starts, it waits for the answer
// to that first; with no answer in time it opens SOS.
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

// A tapped "Message from the office" alert (?office=1) opens the sheet once the messages are read. The link is used once.
function useOfficeMessageLink({ enabled, known, setOpen, load }) {
  const [params, setParams] = useSearchParams();
  const asked = params.get('office') === '1';
  useEffect(() => {
    if (!asked || !known) return;
    if (enabled) Promise.resolve(load()).finally(() => setOpen(true));
    setParams((now) => { const next = new URLSearchParams(now); next.delete('office'); return next; }, { replace: true });
  }, [asked, enabled, known, setOpen, load, setParams]);
}

// The command's answer, or null while there is none.
function useSpokenCommands(openHelp) {
  const [answer, setAnswer] = useState(null);
  const navigate = useNavigate();
  const busy = Boolean(useTechNavigationLock()?.navigationBusy);
  useGlassesVoiceCommands(useCallback((said) => {
    const command = normalizeVoiceCommand(said);
    const spec = specOf(command);
    if (command === 'need_office_help') openHelp();
    // A send under way keeps its page: the stop is closed out after it.
    if (command === 'close_stop' && !busy && !askToCloseStop()) navigate(SCHEDULE);
    if (!spec?.answerKind) return;
    readAnswer(spec.answerKind)
      .then(({ title, lines }) => setAnswer({ title, lines: lines || [] }))
      .catch(() => setAnswer({ title: spec.label, lines: ['Could not check. Try again.'] }));
  }, [busy, navigate, openHelp]));
  return [answer, () => setAnswer(null)];
}

export default function FieldCommands({ user, pathname }) {
  // Messages has a Send button of its own where the Office button floats, so nothing is read there either.
  const chat = useMessageOffice({ active: user.role === 'technician' && !pathname.startsWith('/admin/communications') });
  useOfficeMessageLink(chat);
  const [sosOpen, setSosOpen] = useState(false);
  const [answer, closeAnswer] = useSpokenCommands(useSpokenHelp(chat, setSosOpen));
  return (
    <div className="tech-field tf-page">
      <MessageOfficeButton chat={chat} />
      <MessageOfficeSheet chat={chat} stopKey={null} />
      <TechEmergencySosDrawer open={sosOpen} onClose={() => setSosOpen(false)} reporterId={user.id} />
      {answer && <InfoSheet title={answer.title} onClose={closeAnswer}>{answer.lines.map((line) => <p key={line} className="m-0">{line}</p>)}</InfoSheet>}
    </div>
  );
}
