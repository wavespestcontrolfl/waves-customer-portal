// client/src/components/tech/FastCompleteTreeShrubPestCheck.jsx
//
// The "Live insects found?" block on the Tree & Shrub Fast Complete sheet
// (GATE_TS_PEST_CHECK, owner 2026-10-05). The block shows only when the fast
// context carries `pestCheck` (gate on). Unanswered is allowed and never
// blocks Complete. The one block: Yes with armored scale and no soft scale or
// whitefly, while Merit is on the visit. Rules live in lib/tree-shrub-pest-check.js.
import React, { useCallback, useMemo } from 'react';
import { Button } from '../ui';
import { Chip, ChoiceSection, toggleInSet } from './FastCompleteParts';
import { INSECT_TYPES, LIFE_STAGES, evaluatePestCheck, pestCheckPayload } from '../../lib/tree-shrub-pest-check';
import { useDraftState } from '../../hooks/useSheetDraft';

// state: { enabled, found, types, evaluation, payload, setFound, toggleType }.
// `types` is the lib's list of { key, label }; the server's list wins when it sends one.
export function usePestCheck({ context, rows }) {
  const enabled = !!context && typeof context === 'object';
  const [found, setFoundState] = useDraftState('insectsFound', null);
  const [picked, setPicked] = useDraftState('insects', () => new Set());
  const [lifeStage, setLifeStage] = useDraftState('insectStage', '');
  const types = useMemo(() => {
    const sent = Array.isArray(context?.insectTypes) ? context.insectTypes : [];
    const known = new Map(INSECT_TYPES.map((type) => [type.key, type]));
    const fromServer = sent.map((type) => known.get(type?.key)).filter(Boolean);
    return fromServer.length ? fromServer : INSECT_TYPES;
  }, [context]);
  const setFound = useCallback((value) => {
    setFoundState((prev) => (prev === value ? null : value));
  }, []);
  const toggleType = useCallback((key) => setPicked((prev) => toggleInSet(prev, key)), []);
  const answer = useMemo(() => ({ found, types: [...picked], lifeStage }), [found, picked, lifeStage]);
  const evaluation = useMemo(
    () => (enabled ? evaluatePestCheck(answer, rows) : { blockMessage: '', noteMessages: [], blockedRows: [], blockedLabel: '' }),
    [enabled, answer, rows],
  );
  const payload = enabled ? pestCheckPayload(answer) : null;
  return {
    // Anything the technician answered, for a stop's sheet.
    answered: found != null || picked.size > 0 || !!lifeStage,
    enabled, found, picked, types, lifeStage, evaluation, payload,
    setFound, toggleType, setLifeStage,
  };
}

export function PestCheckSection({ state, locked, onRemoveBlocked }) {
  if (!state.enabled) return null;
  const { found, picked, types, evaluation } = state;
  return (
    <>
      <ChoiceSection title="Live insects found?" columns={2}>
        <Chip disabled={locked} label="Yes" pressed={found === true} onClick={() => state.setFound(true)} />
        <Chip disabled={locked} label="No" pressed={found === false} onClick={() => state.setFound(false)} />
      </ChoiceSection>
      {found === true && (
        <>
          <ChoiceSection title="Target found" columns={2}>
            {types.map((type) => (
              <Chip disabled={locked} key={type.key} label={type.label} pressed={picked.has(type.key)} onClick={() => state.toggleType(type.key)} />
            ))}
          </ChoiceSection>
          <ChoiceSection title="Live stage observed" columns={2}>
            {LIFE_STAGES.map((stage) => (
              <Chip disabled={locked} key={stage.key} label={stage.label} pressed={state.lifeStage === stage.key} onClick={() => state.setLifeStage(state.lifeStage === stage.key ? '' : stage.key)} />
            ))}
          </ChoiceSection>
        </>
      )}
      {evaluation.blockMessage && (
        <>
          <p className="tech-visit-muted tech-visit-status--warn" role="alert">{evaluation.blockMessage}</p>
          {evaluation.blockedRows.length > 0 && evaluation.blockedLabel && (
            <Button type="button" variant="primary" className="tech-visit-action tech-visit-primary tech-visit-wide" disabled={locked} onClick={() => onRemoveBlocked(evaluation.blockedRows)}>
              Remove {evaluation.blockedLabel} from this visit
            </Button>
          )}
        </>
      )}
      {evaluation.noteMessages.map((message) => (
        <p key={message} className="tech-visit-muted" role="status">{message}</p>
      ))}
    </>
  );
}
