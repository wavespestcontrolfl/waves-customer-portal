/**
 * Tech instant answers — one-tap chips and an answer card for the tech
 * Intelligence Bar. Next stop, access notes and last treatment come from
 * GET /tech/answers (deterministic, no model call), never from the
 * Intelligence Bar query route. Renders nothing until the kinds list loads.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  isGlassesBridgeAvailable,
  speakOnGlasses,
  stopGlassesSpeech,
  subscribeGlassesEvents,
} from '../../native/wavesAdminGlasses';
import { dispatchVoiceCommand, normalizeVoiceCommand, WAVES_VOICE_COMMANDS } from './wavesVoiceCommands';

const D = { bg: '#fafaf9', border: '#d6d3d1', teal: '#1c1917', text: '#1c1917', muted: '#57534e', white: '#ffffff' };
const FONT = "'Roboto', system-ui, sans-serif";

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
  const readStyle = {
    padding: '6px 10px',
    background: speaking ? D.teal : 'transparent',
    border: `1px solid ${speaking ? D.teal : D.border}`,
    borderRadius: 4,
    color: speaking ? D.white : D.text,
    fontSize: 14,
    fontWeight: 500,
    cursor: 'pointer',
    fontFamily: FONT,
  };
  return (
    <div style={{ padding: '0 12px 12px' }} aria-live="polite">
      <div role={card.error ? 'alert' : undefined} style={{ border: `1px solid ${D.border}`, borderRadius: 4, background: D.bg, padding: '10px 12px', fontFamily: FONT }}>
        <div style={{ fontSize: 14, fontWeight: 500, color: D.text, marginBottom: 6 }}>{card.title}</div>
        {card.lines.map((line, i) => (
          <div key={i} style={{ fontSize: 14, lineHeight: 1.6, color: D.text }}>{line}</div>
        ))}
        <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {canReadAloud && (
            <button type="button" onClick={onToggleReadAloud} aria-pressed={speaking} style={readStyle}>
              {speaking ? 'Stop' : 'Read aloud'}
            </button>
          )}
          <button type="button" onClick={onClose} aria-label="Close answer" style={{
            padding: '6px 10px', background: 'transparent', border: `1px solid ${D.border}`,
            borderRadius: 4, color: D.muted, fontSize: 14, fontWeight: 500, cursor: 'pointer', fontFamily: FONT,
          }}>Close</button>
        </div>
      </div>
    </div>
  );
}

function InstantAnswerChips({ kinds, busy, onOpen, onVoiceCommand }) {
  return (
    <div style={{ padding: '0 12px 10px' }}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        {kinds.map(k => (
          <button key={k.kind} type="button" onClick={() => onOpen(k.kind)} disabled={busy} style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '10px 10px',
            background: D.bg, border: `1px solid ${D.border}`, borderRadius: 4,
            color: D.muted, fontSize: 14, fontWeight: 500, cursor: busy ? 'not-allowed' : 'pointer',
            opacity: busy ? 0.6 : 1, fontFamily: FONT, textAlign: 'left',
          }}>
            <span>{k.label}</span>
          </button>
        ))}
      </div>
      <div aria-label="Waves Voice quick commands" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
        {WAVES_VOICE_COMMANDS.filter((c) => !c.answerKind).map((cmd) => (
          <button
            key={cmd.id}
            type="button"
            disabled={busy}
            onClick={() => onVoiceCommand(cmd.id, 'chip')}
            style={{
              padding: '8px 10px', background: D.white, border: `1px solid ${D.border}`,
              borderRadius: 4, color: D.text, fontSize: 13, fontWeight: 500,
              cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1, fontFamily: FONT,
            }}
          >
            {cmd.label}
          </button>
        ))}
      </div>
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

// techFetch is the bar's own fetch helper (bearer token, throws on non-2xx).
export default function TechInstantAnswers({ techFetch, expanded, response, loading }) {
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

  return <InstantAnswerChips kinds={kinds} busy={busy} onOpen={open} onVoiceCommand={runVoiceCommand} />;
}
