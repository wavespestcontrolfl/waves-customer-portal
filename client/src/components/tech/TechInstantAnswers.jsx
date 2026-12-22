// admin-ui-standard: v1
/**
 * Tech instant answers: one-tap buttons and an answer card about the current
 * or next stop (Schedule > Resources). The answers come from GET /tech/answers
 * (deterministic, no model call), never from the Intelligence Bar query route.
 * Renders nothing until the kinds list loads.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  isGlassesBridgeAvailable,
  speakOnGlasses,
  stopGlassesSpeech,
  subscribeGlassesEvents,
} from '../../native/wavesAdminGlasses';
import { Button } from '../ui';
import { dispatchVoiceCommand, normalizeVoiceCommand, WAVES_VOICE_COMMANDS } from './wavesVoiceCommands';

function speechSupported() {
  if (isGlassesBridgeAvailable()) return true;
  return typeof window !== 'undefined'
    && typeof window.speechSynthesis?.speak === 'function'
    && typeof window.SpeechSynthesisUtterance === 'function';
}

function browserSpeechSupported() {
  return typeof window !== 'undefined'
    && typeof window.speechSynthesis?.speak === 'function'
    && typeof window.SpeechSynthesisUtterance === 'function';
}

function spokenAnswerText(card) {
  if (!card) return '';
  return [card.title, ...(card.lines || [])]
    .map(part => String(part ?? '').trim())
    .filter(Boolean)
    .join('. ');
}

function InstantAnswerCard({ card, canReadAloud, speaking, onToggleReadAloud, onClose }) {
  return (
    <div className="px-3 pb-3" aria-live="polite">
      <div role={card.error ? 'alert' : undefined} className="text-16 text-ink-primary">
        <div className="mb-1 font-medium">{card.title}</div>
        {card.lines.map((line, i) => <div key={i} className="break-words">{line}</div>)}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {canReadAloud && (
            <Button variant="primary" density="comfortable" className="min-h-12" onClick={onToggleReadAloud} aria-pressed={speaking}>
              {speaking ? 'Stop' : 'Read aloud'}
            </Button>
          )}
          <Button variant="ghost" density="comfortable" className="min-h-12" onClick={onClose} aria-label="Close answer">Close</Button>
        </div>
      </div>
    </div>
  );
}

function InstantAnswerChips({ kinds, commands, busy, onOpen, onVoiceCommand }) {
  const actions = [
    ...kinds.map((k) => ({ key: k.kind, label: k.label, run: () => onOpen(k.kind) })),
    ...commands.map((c) => ({ key: c.id, label: c.label, run: () => onVoiceCommand(c.id, 'chip') })),
  ];
  return (
    <div className="grid grid-cols-2 gap-2 px-3 pb-3">
      {actions.map((a) => (
        <Button key={a.key} variant="primary" density="comfortable" className="min-h-12" disabled={busy} onClick={a.run}>{a.label}</Button>
      ))}
    </div>
  );
}

function estimateSpeechMs(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return Math.min(180000, Math.max(15000, words * 900 + 10000));
}

function speakNativeAnswer({ text, token, speechTokenRef, speakingRef, nativeCleanupRef, setSpeaking, setCard }) {
  nativeCleanupRef.current?.();
  speakingRef.current = true;
  setSpeaking(true);
  const done = () => {
    nativeCleanupRef.current?.();
    if (speechTokenRef.current !== token) return;
    speakingRef.current = false;
    setSpeaking(false);
  };
  const timer = setTimeout(() => {
    stopGlassesSpeech().catch(() => {});
    done();
  }, estimateSpeechMs(text));
  const unsub = subscribeGlassesEvents((ev) => {
    if (ev?.event === 'speechFinished') done();
  });
  nativeCleanupRef.current = () => {
    clearTimeout(timer);
    unsub();
    nativeCleanupRef.current = null;
  };
  speakOnGlasses(text, { privateOnly: true })
    .then((res) => {
      if (speechTokenRef.current !== token || res?.status === 'ok') return;
      done();
      if (res?.message) setCard((prev) => (prev ? { ...prev, lines: [...prev.lines, res.message] } : prev));
    })
    .catch(done);
}

const SHELL_COMMANDS = WAVES_VOICE_COMMANDS.filter((c) => !c.answerKind);

// techFetch: bearer token, throws on non-2xx. The shell commands (Close stop, Need office help)
// work only inside TechFieldShell, which listens for them; leave them out anywhere else.
export default function TechInstantAnswers({ techFetch, expanded, response, loading, shellCommands = true }) {
  const [kinds, setKinds] = useState([]);
  const [card, setCard] = useState(null);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const speakingRef = useRef(false);
  const speechTokenRef = useRef(0);
  const nativeCleanupRef = useRef(null);
  const openReqRef = useRef(0);

  const cancelOwnedSpeech = useCallback(() => {
    speechTokenRef.current += 1;
    nativeCleanupRef.current?.();
    if (!speakingRef.current) return;
    speakingRef.current = false;
    if (isGlassesBridgeAvailable()) stopGlassesSpeech().catch(() => {});
    try { window.speechSynthesis?.cancel?.(); } catch { /* ignore */ }
  }, []);

  const stopSpeaking = useCallback(() => { cancelOwnedSpeech(); setSpeaking(false); }, [cancelOwnedSpeech]);

  useEffect(() => () => { openReqRef.current += 1; cancelOwnedSpeech(); }, [cancelOwnedSpeech]);

  useEffect(() => {
    let alive = true;
    techFetch('/tech/answers')
      .then(d => { if (alive) setKinds(Array.isArray(d.kinds) ? d.kinds : []); })
      .catch(() => {});
    return () => { alive = false; };
  }, [techFetch]);

  // A question sent to the AI bar replaces any instant answer.
  useEffect(() => {
    if (!loading) return;
    openReqRef.current += 1;
    stopSpeaking();
    setBusy(false);
    setCard(null);
  }, [loading, stopSpeaking]);

  const open = useCallback(async (kind) => {
    const reqId = openReqRef.current + 1;
    openReqRef.current = reqId;
    stopSpeaking();
    setBusy(true);
    try {
      const d = await techFetch(`/tech/answers/${encodeURIComponent(kind)}`);
      if (openReqRef.current !== reqId) return;
      setCard({ title: d.title, lines: Array.isArray(d.lines) ? d.lines : [] });
    } catch {
      if (openReqRef.current !== reqId) return;
      setCard({ title: 'Not available', lines: ['This answer could not be loaded. Try again.'], error: true });
    }
    if (openReqRef.current === reqId) setBusy(false);
  }, [stopSpeaking, techFetch]);

  const runVoiceCommand = useCallback((rawCommand, source = 'ui') => {
    const cmd = normalizeVoiceCommand(rawCommand);
    if (!cmd) return;
    const spec = WAVES_VOICE_COMMANDS.find((c) => c.id === cmd);
    if (spec?.answerKind) open(spec.answerKind);
    else dispatchVoiceCommand(cmd, source);
  }, [open]);

  const closeCard = () => {
    openReqRef.current += 1;
    stopSpeaking();
    setCard(null);
  };

  // Must invoke cancel() and speak() synchronously inside the tap handler
  // so iOS Safari / WKWebView transient user activation never drops speech.
  // Inside Waves Admin iOS, route through native glasses audio (silenced while driving or on CarPlay).
  const toggleReadAloud = () => {
    if (speakingRef.current) {
      stopSpeaking();
      return;
    }
    if (!speechSupported()) return;
    const text = spokenAnswerText(card);
    if (!text) return;

    const token = speechTokenRef.current + 1;
    speechTokenRef.current = token;
    if (isGlassesBridgeAvailable()) {
      speakNativeAnswer({ text, token, speechTokenRef, speakingRef, nativeCleanupRef, setSpeaking, setCard });
      return;
    }
    if (!browserSpeechSupported()) return;
    const utterance = new window.SpeechSynthesisUtterance(text);
    const finish = () => {
      if (speechTokenRef.current !== token) return;
      speakingRef.current = false;
      setSpeaking(false);
    };
    utterance.onend = finish;
    utterance.onerror = finish;

    try {
      if (typeof window.speechSynthesis.cancel === 'function') {
        window.speechSynthesis.cancel();
      }
      speakingRef.current = true;
      setSpeaking(true);
      window.speechSynthesis.speak(utterance);
    } catch {
      if (speechTokenRef.current === token) {
        speakingRef.current = false;
        setSpeaking(false);
      }
    }
  };

  if (!kinds.length) return null;

  if (card) {
    const canReadAloud = Boolean(!card.error && speechSupported() && spokenAnswerText(card));
    return (
      <InstantAnswerCard
        card={card}
        canReadAloud={canReadAloud}
        speaking={speaking}
        onToggleReadAloud={toggleReadAloud}
        onClose={closeCard}
      />
    );
  }

  // Chips sit where the quick actions sit: open bar, no AI answer, not loading.
  if (!expanded || response || loading) return null;

  return <InstantAnswerChips kinds={kinds} commands={shellCommands ? SHELL_COMMANDS : []} busy={busy} onOpen={open} onVoiceCommand={runVoiceCommand} />;
}
