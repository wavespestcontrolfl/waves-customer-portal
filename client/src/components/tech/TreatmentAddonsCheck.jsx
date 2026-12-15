// client/src/components/tech/TreatmentAddonsCheck.jsx
// Combined-visit treatment add-on confirmation + office-only skip tracking (Same-Driveway PR 1C).
import { useCallback, useState } from 'react';

const NON_TREATMENT_ONE_TIME_ADDON_KEYS = new Set(['waveguard_membership', 'waveguard_initial_setup']);
const NON_TREATMENT_ADDON_RE = /(termite_bond|\bbond\b|waveguard_membership|waveguard_initial_setup|waveguard\s+(?:membership|initial\s+setup|plan|tier|enrollment|fee)|membership|setup_fee|setup fee|enrollment|onboarding|annual_prepay|^area_addon_|wdo_inspection|assessment|consultation)/i;
const STRUCTURED_REPORT_HEADING_RE = /^\s*(?:WHAT WE FOUND|WHAT WE DID|WHAT TO EXPECT|TODAY['’]S|FINDINGS|TREATMENT|RECOMMENDATIONS|SERVICE SUMMARY)\s*[:\n]/im;
const isTreatmentAddonRow = (a) => {
  const key = String(a?.serviceKey || a?.service_key_snapshot || '').trim();
  const name = String(a?.serviceName || a?.service_name || '').trim();
  return Boolean(a && (a.id || name))
    && !NON_TREATMENT_ONE_TIME_ADDON_KEYS.has(key)
    && !NON_TREATMENT_ADDON_RE.test(key)
    && !NON_TREATMENT_ADDON_RE.test(name);
};
export const treatmentAddonsFromContext = (data) => (Array.isArray(data?.treatmentAddons) ? data.treatmentAddons.filter((a) => a && (a.id || a.serviceName)) : []);
export const treatmentAddonsFromService = (service) => (Array.isArray(service?.serviceAddons) ? service.serviceAddons.filter(isTreatmentAddonRow).map((a) => ({
  id: a.id, serviceId: a.serviceId || a.service_id || null, serviceKey: a.serviceKey || a.service_key_snapshot || null,
  serviceName: String(a.serviceName || a.service_name || '').trim() || 'Additional treatment',
})) : []);
export const treatmentAddonsContextFrom = (data) => ({ treatmentAddons: treatmentAddonsFromContext(data), treatmentAddonsUnavailable: data?.treatmentAddonsUnavailable === true });
const addonKeyOf = (addon) => String(addon.id || addon.serviceKey || addon.serviceName);

export function treatmentAddonsHoldReason(addons, answers, unavailable = false) {
  if (unavailable) return 'Could not verify additional treatments on this visit — reload before closing';
  if (!Array.isArray(addons) || !addons.length) return '';
  for (const addon of addons) {
    const ans = answers?.[addonKeyOf(addon)];
    if (!ans || (ans.status !== 'done' && ans.status !== 'not_done')) return `Confirm ${addon.serviceName || 'add-on treatment'} (Done or Not done) before closing`;
    if (ans.status === 'done' && !String(ans.doneNote || '').trim()) return `Add a short treatment note for ${addon.serviceName || 'add-on treatment'} before closing`;
  }
  return '';
}

export function appendTreatmentAddonsToNote(baseNote, addons, answers) {
  if (!Array.isArray(addons) || !addons.length) return baseNote || '';
  const doneLines = addons.map((addon) => {
    const ans = answers?.[addonKeyOf(addon)];
    const detail = ans?.status === 'done' ? String(ans.doneNote || '').trim() : '';
    return detail ? `${addon.serviceName}: ${detail}` : null;
  }).filter(Boolean);
  if (!doneLines.length) return baseNote || '';
  const prefix = String(baseNote || '').trim();
  return prefix ? `${prefix}\n${doneLines.join(' ')}` : doneLines.join(' ');
}

export function useTreatmentAddonsCheck(addons, unavailable = false) {
  const list = Array.isArray(addons) ? addons : [];
  const [answers, setAnswers] = useState({});
  const setAnswer = useCallback((key, patch) => setAnswers((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), ...patch } })), []);
  const holdReason = useCallback((existingReason) => existingReason || treatmentAddonsHoldReason(list, answers, unavailable), [list, answers, unavailable]);
  const withNote = useCallback((form) => (list.length ? { ...form, note: appendTreatmentAddonsToNote(form.note, list, answers) } : form), [list, answers]);
  const notDoneField = useCallback(() => {
    if (!list.length) return { treatmentAddonCheckEnforced: true };
    const treatmentAddonOutcomes = list.map((addon) => {
      const ans = answers[addonKeyOf(addon)];
      if (!ans || (ans.status !== 'done' && ans.status !== 'not_done')) return null;
      return {
        id: addon.id != null ? String(addon.id) : null,
        serviceName: addon.serviceName,
        status: ans.status,
        ...(ans.status === 'done' ? { note: String(ans.doneNote || '').trim() || undefined } : {}),
        ...(ans.status === 'not_done' ? { reason: String(ans.officeReason || '').trim() || undefined } : {}),
      };
    }).filter(Boolean);
    const notDoneTreatmentAddons = treatmentAddonOutcomes
      .filter((o) => o.status === 'not_done')
      .map(({ id, serviceName, reason }) => ({ id, serviceName, ...(reason ? { reason } : {}) }));
    return {
      treatmentAddonCheckEnforced: true,
      ...(treatmentAddonOutcomes.length ? { treatmentAddonOutcomes } : {}),
      ...(notDoneTreatmentAddons.length ? { notDoneTreatmentAddons } : {}),
    };
  }, [list, answers]);
  const appendTo = useCallback((note) => (list.length ? appendTreatmentAddonsToNote(note, list, answers) : (note || '')), [list, answers]);
  const completionPanelHold = useCallback(({ quickComplete = false, isIncompleteVisit = false } = {}) => (
    (quickComplete || isIncompleteVisit) ? '' : treatmentAddonsHoldReason(list, answers, unavailable)
  ), [list, answers, unavailable]);
  const applyToCompletionBody = useCallback((body, { quickComplete = false, isIncompleteVisit = false } = {}) => {
    if (!body || quickComplete || isIncompleteVisit) return body;
    if (list.length) {
      const structured = body.aiReportUsed === true || STRUCTURED_REPORT_HEADING_RE.test(String(body.technicianNotes || ''));
      if (!structured) body.technicianNotes = appendTreatmentAddonsToNote(body.technicianNotes, list, answers);
    }
    Object.assign(body, notDoneField());
    return body;
  }, [list, answers, notDoneField]);
  return { addons: list, unavailable, answers, setAnswer, holdReason, withNote, appendTo, completionPanelHold, notDoneField, applyToCompletionBody };
}

export function TreatmentAddonsSection({ check, locked = false, onlyWhenHeld = false }) {
  if (!check || (!check.addons.length && !check.unavailable)) return null;
  if (onlyWhenHeld && !check.holdReason('')) return null;
  if (check.unavailable) {
    return <section className="tech-addon-check" role="alert"><h4 className="tech-addon-check-title">Could not load additional treatments — reload before closing.</h4></section>;
  }
  return (
    <section className="tech-addon-check" aria-label="Additional treatments on this visit">
      <h4 className="tech-addon-check-title">Also on this visit — confirm each treatment</h4>
      {check.addons.map((addon) => {
        const key = addonKeyOf(addon);
        const ans = check.answers[key] || {};
        return (
          <div key={key} className="tech-addon-check-row">
            <div className="tech-addon-check-name">{addon.serviceName}</div>
            <div className="tech-addon-check-pills" role="group" aria-label={`Status for ${addon.serviceName}`}>
              <button type="button" className={`tech-addon-pill${ans.status === 'done' ? ' is-selected' : ''}`} aria-pressed={ans.status === 'done'} disabled={locked} onClick={() => check.setAnswer(key, { status: 'done' })}>Done</button>
              <button type="button" className={`tech-addon-pill${ans.status === 'not_done' ? ' is-selected' : ''}`} aria-pressed={ans.status === 'not_done'} disabled={locked} onClick={() => check.setAnswer(key, { status: 'not_done' })}>Not done — tell office</button>
            </div>
            {ans.status === 'done' && <input type="text" className="tech-addon-input" aria-label={`Treatment note for ${addon.serviceName}`} placeholder={`Product / work done for ${addon.serviceName} (required)`} value={ans.doneNote || ''} disabled={locked} onChange={(e) => check.setAnswer(key, { doneNote: e.target.value })} />}
            {ans.status === 'not_done' && <input type="text" className="tech-addon-input" aria-label={`Office note for ${addon.serviceName}`} placeholder="Optional note for office (never texted to customer)" value={ans.officeReason || ''} disabled={locked} onChange={(e) => check.setAnswer(key, { officeReason: e.target.value })} />}
          </div>
        );
      })}
    </section>
  );
}
