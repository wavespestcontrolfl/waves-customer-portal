import { useEffect } from 'react';
import {
  checkGlassesCapability,
  consumePendingGlassesVoiceCommand,
  isGlassesBridgeAvailable,
  subscribeGlassesEvents,
} from '../../native/wavesAdminGlasses';

/**
 * Tier 1 Phone-First Waves Voice Command contract (owner 2026-12-19).
 *
 * Works identically on Matt's iPhone (no glasses), Adam's iPhone + Ray-Ban Meta Gen 3,
 * and iOS Siri / Action Button App Intents.
 *
 * Hard safety fence:
 *   - Strictly limited to 5 read / navigation / help commands.
 *   - NEVER triggers En Route (which sends customer tracking SMS), customer texts,
 *     automated closeout sends, or server gate-code lookups (dropped by owner ruling).
 */
export const WAVES_VOICE_EVENT = 'waves:voice-command';

export const WAVES_VOICE_COMMANDS = Object.freeze([
  Object.freeze({ id: 'close_stop', label: 'Close stop', answerKind: null }),
  Object.freeze({ id: 'what_remains', label: 'What remains?', answerKind: 'departure_check' }),
  Object.freeze({ id: 'what_did_we_promise', label: 'What did we promise?', answerKind: null }),
  Object.freeze({ id: 'need_office_help', label: 'Need office help', answerKind: null }),
  Object.freeze({ id: 'next_stop', label: 'Next stop', answerKind: 'next_stop' }),
]);

const ALLOWED_COMMAND_IDS = new Set(WAVES_VOICE_COMMANDS.map((c) => c.id));

export function normalizeVoiceCommand(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return ALLOWED_COMMAND_IDS.has(clean) ? clean : null;
}

const SPOKEN_PATTERNS = [
  ['close_stop', /\b(close\s+stop|finish\s+stop|close\s+visit|complete\s+stop)\b/i],
  ['what_remains', /\b(what\s+remains|what'?s\s+left|anything\s+left|departure\s+check|where\s+was\s+i)\b/i],
  ['what_did_we_promise', /\b(what\s+did\s+we\s+promise|customer\s+promise|promises|what\s+was\s+promised)\b/i],
  ['need_office_help', /\b(need\s+office\s+help|ask\s+adam|office\s+help|field\s+help)\b/i],
  ['next_stop', /\b(next\s+stop|where\s+next|next\s+house|next\s+visit)\b/i],
];

export function matchSpokenVoiceCommand(transcript) {
  const text = String(transcript || '').trim();
  if (!text) return null;
  for (const [id, pattern] of SPOKEN_PATTERNS) {
    if (pattern.test(text)) return id;
  }
  return null;
}

let pendingCloseStop = false;

export function dispatchVoiceCommand(rawCommand, source = 'ui') {
  const command = normalizeVoiceCommand(rawCommand);
  if (!command || typeof window === 'undefined') return null;
  if (command === 'close_stop') pendingCloseStop = true;
  window.dispatchEvent(new CustomEvent(WAVES_VOICE_EVENT, { detail: { command, source } }));
  return command;
}

export function useGlassesVoiceCommands(onCommand) {
  useEffect(() => {
    if (!isGlassesBridgeAvailable() || typeof onCommand !== 'function') return undefined;
    let alive = true;
    let unsub = () => {};
    checkGlassesCapability()
      .then((supported) => {
        if (!alive || !supported) return undefined;
        unsub = subscribeGlassesEvents((ev) => {
          if (alive && ev?.event === 'voiceCommand' && ev.command) onCommand(ev.command, ev.source || 'siriIntent');
        });
        return consumePendingGlassesVoiceCommand()
          .then((res) => { if (alive && res?.command) onCommand(res.command, 'siriIntent'); });
      })
      .catch(() => {});
    return () => {
      alive = false;
      unsub();
    };
  }, [onCommand]);
}

export function useCloseStopVoiceCommand(onCloseStop) {
  useEffect(() => {
    if (pendingCloseStop) { pendingCloseStop = false; onCloseStop(); }
    const onVoice = (ev) => {
      if (ev?.detail?.command === 'close_stop') { pendingCloseStop = false; onCloseStop(); }
    };
    window.addEventListener(WAVES_VOICE_EVENT, onVoice);
    return () => window.removeEventListener(WAVES_VOICE_EVENT, onVoice);
  }, [onCloseStop]);
}
