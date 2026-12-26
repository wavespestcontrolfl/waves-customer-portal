import { useEffect, useState } from 'react';
import { Check, Mic, X } from 'lucide-react';
import useMicMeter, { formatElapsed } from '../../hooks/useMicMeter';
import { COLORS } from '../../theme-brand';
import useAskMic, { canRecord } from './useAskMic';

const NAVY = COLORS.glassNavy;
const round = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: 44, height: 44, padding: 0,
  border: 0, borderRadius: 10, background: 'transparent', color: NAVY, cursor: 'pointer',
};
const SAY = { starting: 'Starting the microphone', recording: 'Listening', sending: 'Writing it down' };

// The mic inside the estimate's Ask Waves box (owner 2026-12-26). It sits at the box's right end; while the customer
// talks, a bar covers the whole row (the form is the positioned parent) with cancel, the time and done. The glass theme
// lifts the text box, so both sit above it. Hidden where the browser cannot record and in
// the customer app.
export default function AskMic({ token, askToken, disabled, onHeard, onProblem }) {
  const [supported] = useState(canRecord);
  const { phase, start, cancel, finish } = useAskMic({ token, askToken, onHeard, onProblem });
  // Another question was asked (a sample one, say): that one wins and the clip is dropped.
  useEffect(() => { if (disabled) cancel(); }, [disabled, cancel]);
  const { elapsedSeconds } = useMicMeter(null, phase === 'recording');
  if (!supported) return null;
  if (phase === 'idle') {
    return (
      <button type="button" aria-label="Say your question" title="Say your question" disabled={disabled} onClick={start}
        style={{ ...round, position: 'relative', zIndex: 3, gridArea: '1 / 1', placeSelf: 'center end', marginRight: 4, opacity: disabled ? 0.5 : 1 }}>
        <Mic size={22} aria-hidden />
      </button>
    );
  }
  return (
    <div style={{
      position: 'absolute', zIndex: 3, inset: 0, display: 'flex', alignItems: 'center', gap: 4, padding: '0 4px', boxSizing: 'border-box',
      border: `1px solid ${NAVY}`, borderRadius: 10, background: '#F8FCFE', color: NAVY, fontSize: 16, fontWeight: 600,
    }}>
      <button type="button" aria-label="Cancel" onClick={cancel} style={round}><X size={22} aria-hidden /></button>
      <span role="status" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{SAY[phase]}</span>
      {phase === 'recording' ? (
        <>
          <span aria-hidden style={{ fontVariantNumeric: 'tabular-nums' }}>{formatElapsed(elapsedSeconds)}</span>
          <button type="button" aria-label="Done talking" onClick={finish} style={{ ...round, background: NAVY, color: COLORS.white, height: 38 }}>
            <Check size={22} aria-hidden />
          </button>
        </>
      ) : null}
    </div>
  );
}
