/**
 * Phase 4A Service Reports Redesign — Living Specialty Visuals (Batch A).
 *
 * Deterministic ($0/mo extra AI spend), live-web-only (`mode === 'live' && !preview`)
 * structured visual metadata for high-volume specialty services outside the
 * Core 6 V2 dashboards and commercial/legal PDF surfaces:
 *   1. rodent_suite (Exclusion w/ Whole-Home-only 1-Year Guarantee, check-only Trapping, Sanitation)
 *   2. waves_mister (Automated misting system tank/nozzle/schedule visual; excludes Refill & Design riders)
 *   3. bed_bug (Interactive 21-day elimination lifecycle curve + Whole-Home Guarantee guard)
 *   4. flea (Interactive flea lifecycle curve + pet & home readiness checklist)
 *
 * Hard fences:
 *  - Never emits for WDO inspections or Pre-Slab certificates.
 *  - Never emits for PDF, static, SMS preview, or admin/inspector preview renders.
 *  - Never overrides Core 6 V2 primary dashboards.
 *  - Screens all free-text fields via `customerCopyViolations` + `validateCustomerCopy`.
 */

const { validateCustomerCopy } = require('./customer-copy-forbidden');
const { customerCopyViolations } = require('./technician-report-copy');
const { sanitizeBusinessCopy } = require('./commercial-partner-mode');
const { detectPhase4BFamily, buildPhase4BVisual } = require('./specialty-visuals-phase4b');

const WDO_OR_PRESLAB_RE = /\b(wdo|wood[\s-]?destroying|pre[\s-]?slab|pre[\s-]?treatment[\s_-]*(?:termite|certificate)|certificate of compliance)\b/i;
const MISTING_RIDER_RE = /\b(?:mosquito_misting_refill|misting[\s_-]*(?:refill|design)|mister[\s_-]*(?:refill|design)|system[\s_-]*design[\s_-]*visit|solution[\s_-]*refill)\b/i;
const MISTING_SERVICE_RE = /\b(?:mosquito_misting_(?:service|install|system)|waves[\s_-]*mister|mosquito[\s_-]*misting|misting[\s_-]*system)\b/i;
const WHOLE_HOME_EXCLUSION_RE = /\b(whole[\s_-]*home|full[\s_-]*(?:home|structure|property|facility)|complete[\s_-]*(?:rodent[\s_-]*)?exclusion)\b/i;
const SPOT_OR_TEMP_EXCLUSION_RE = /\b(spot[\s_-]*seal|partial|temporary[\s_-]*seal|inspection[\s_-]*only|check[\s_-]*only|single[\s_-]*entry)\b/i;
const WHOLE_HOME_BED_BUG_RE = /\b(whole[\s_-]*home|full[\s_-]*(?:home|structure)|all[\s_-]*rooms|full[\s_-]*treatment[\s_-]*guarantee|complete[\s_-]*bed[\s_-]*bug)\b/i;
const SPOT_OR_INSPECT_BED_BUG_RE = /\b(spot|single[\s_-]*room|targeted[\s_-]*room|inspection\s*\/\s*monitoring\s*only|inspection[\s_-]*only)\b/i;

function sanitizeSpecialtyText(rawText, { fallback = '', commercialMode = false } = {}) {
  const cleanedRaw = String(rawText == null ? '' : rawText).replace(/\s+/g, ' ').trim();
  if (!cleanedRaw) return fallback;
  const candidate = commercialMode
    ? sanitizeBusinessCopy(cleanedRaw, { fallback: '' })
    : cleanedRaw;
  if (!candidate) return fallback;
  if (customerCopyViolations(candidate).length > 0 || !validateCustomerCopy(candidate)) {
    return fallback;
  }
  return candidate;
}

function sanitizeStringList(list, { commercialMode = false, limit = 8 } = {}) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const clean = sanitizeSpecialtyText(raw, { fallback: '', commercialMode });
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function collectTypedReports(data) {
  const reports = [];
  if (data?.typedReport) reports.push(data.typedReport);
  for (const c of Array.isArray(data?.companionReports) ? data.companionReports : []) {
    if (c && !c.internalOnly) reports.push(c);
  }
  return reports;
}

function findFieldValues(reports, targetKeys) {
  const keySet = new Set(targetKeys);
  const values = [];
  for (const rep of reports) {
    for (const f of Array.isArray(rep?.findings) ? rep.findings : []) {
      if (!keySet.has(f?.fieldKey)) continue;
      if (Array.isArray(f.customerValueParts) && f.customerValueParts.length) {
        values.push(...f.customerValueParts);
      } else if (f.customerValueLabel || f.value) {
        values.push(f.customerValueLabel || f.value);
      }
    }
  }
  return values;
}

function hasCore6PrimaryDashboard(data) {
  if (!data) return false;
  if (data.pestReportV2 || data.mosquitoReportV2) return true;
  if (data.termiteReportV2 && data.termiteReportV2.source !== 'companion') return true;
  if (data.cockroachReportV2 && data.cockroachReportV2.source !== 'companion') return true;
  return (data.serviceLine === 'lawn' || data.serviceLine === 'tree_shrub') && Boolean(data.reportV2);
}

function combinedServiceSignature(data, service) {
  return [
    service?.service_key,
    service?.service_type,
    data?.serviceType,
    data?.typedReport?.type,
    data?.typedReport?.reportTypeLabel,
    data?.serviceLine,
  ].filter(Boolean).join(' ');
}

function isSpecialtyEligible({ data, service, mode, preview }) {
  if (mode !== 'live' || preview) return false;
  if (!data || hasCore6PrimaryDashboard(data)) return false;
  const sig = combinedServiceSignature(data, service);
  if (WDO_OR_PRESLAB_RE.test(sig)) return false;
  if (MISTING_RIDER_RE.test(sig)) return false;
  return true;
}

function detectRodentSubtype(sig, reports, stationMap) {
  if (reports.some((r) => r.type === 'rodent_sanitation') || /\bsanitation\b/i.test(sig)) {
    return 'sanitation';
  }
  if (reports.some((r) => r.type === 'rodent_exclusion') || /\bexclusion\b/i.test(sig)) {
    return 'exclusion';
  }
  if (reports.some((r) => r.type === 'rodent_trapping' || r.type === 'rodent_bait_station') || stationMap?.available) {
    return 'trapping';
  }
  return 'trapping';
}

function isWholeHomeExclusionConfirmed({ data, service, reports, workCompleted }) {
  const scopeText = [
    service?.service_type,
    service?.service_key,
    data?.serviceType,
    data?.typedReport?.todaysResult?.headline,
    service?.structured_notes?.scopeLabel,
    ...findFieldValues(reports, ['exclusion_work_completed']),
  ].filter(Boolean).join(' ');
  if (SPOT_OR_TEMP_EXCLUSION_RE.test(scopeText)) return false;
  const hasPermanent = workCompleted.some((w) => /permanent exclusion repair/i.test(w));
  return WHOLE_HOME_EXCLUSION_RE.test(scopeText) && (hasPermanent || workCompleted.length === 0);
}

function pluralSuffix(n) {
  return n === 1 ? '' : 's';
}

function formatTrappingCountLabel({ stationMap, initialSetup, setupCountVerified }) {
  if (initialSetup && !setupCountVerified) return 'Trap placement locations documented';
  const summary = stationMap?.summary || {};
  const stations = stationMap?.stations || [];
  const total = Number(summary.total ?? stations.length) || 0;
  const hasChecked = Object.prototype.hasOwnProperty.call(summary, 'checked');
  const checked = hasChecked ? Number(summary.checked) || 0 : total;
  if (initialSetup) {
    return checked > 0 ? `${checked} trap${pluralSuffix(checked)} placed this visit` : 'Trap placement locations documented';
  }
  if (!total || checked === 0) return 'Monitoring program documented on this visit';
  if (checked < total) return `${checked} of ${total} monitoring stations checked this visit`;
  return `${total} station${pluralSuffix(total)} checked this visit`;
}

function buildRodentTrappingStats({ stationMap, reports, commercialMode }) {
  const program = stationMap?.program || 'trapping';
  const initialSetup = stationMap?.initialSetup === true && program === 'trapping';
  const setupCountVerified = stationMap?.setupCountVerified !== false;
  const trapsChecked = findFieldValues(reports, ['traps_checked', 'stations_checked']);
  const captures = findFieldValues(reports, ['captures', 'trap_activity']);
  const summary = stationMap?.summary;
  const countLabel = summary?.installed
    ? `${summary.total} station${pluralSuffix(summary.total)} installed this visit`
    : formatTrappingCountLabel({ stationMap, initialSetup, setupCountVerified });

  return {
    initialSetup,
    setupCountVerified,
    summaryLine: sanitizeSpecialtyText(countLabel, { fallback: 'Monitoring documented this visit.', commercialMode }),
    checkNotes: sanitizeStringList([...trapsChecked, ...captures], { commercialMode, limit: 4 }),
    guaranteeBadge: null,
  };
}

function isClearConcernItem(item) {
  return /^(?:none|no|none observed|none noted|n\/?a|no limitations|no (?:remaining )?concerns(?: observed)?)$/i.test(String(item || '').trim());
}

function hasActiveExclusionWork(rawWork, cleanWork, sig = '') {
  const values = rawWork.length ? rawWork : cleanWork;
  if (!values.length) return !/\binspection\b/i.test(sig);
  return values.some((item) => !/^(?:inspection only|none|n\/?a)$/i.test(String(item || '').trim()));
}

function buildRodentSanitationVisual({ reports, workCompleted, remainingConcerns, clean }) {
  const sanWorkText = findFieldValues(reports, ['sanitation_work_completed']).join(' ');
  const hasCleanup = /\b(removed|hepa|disinfected|sanitized|bagged)\b/i.test(sanWorkText);
  const notFound = /rodent not found after search/i.test(sanWorkText) && !hasCleanup;
  const odorTreated = /odor treated|deodorized/i.test(sanWorkText);
  if (notFound) {
    return {
      family: 'rodent_suite',
      subtype: 'sanitation',
      eyebrow: 'Odor Treatment & Search',
      title: 'Search & Odor-Control Review',
      subtitle: clean(
        odorTreated
          ? 'Thorough search completed across accessible areas without locating remains; odor treatment applied where strongest.'
          : 'Thorough search completed across accessible areas without locating remains.',
        'Accessible search and odor control documented on this visit.',
      ),
      entryPoints: [],
      materials: [],
      workCompleted,
      remainingConcerns,
      guaranteeBadge: null,
      scopeNote: 'One complimentary follow-up recheck is available within 14 days if odor persists.',
    };
  }
  const subtitle = hasCleanup
    ? 'Targeted cleanup, disinfection, and containment documented for serviced areas.'
    : 'Accessible zone review and documented service steps recorded for this visit.';
  return {
    family: 'rodent_suite',
    subtype: 'sanitation',
    eyebrow: 'Rodent Sanitation Cleanup',
    title: 'Attic & Affected Zone Remediation',
    subtitle: clean(subtitle, 'Documented sanitation review completed on this visit.'),
    entryPoints: [],
    materials: [],
    workCompleted,
    remainingConcerns,
    guaranteeBadge: null,
    scopeNote: null,
  };
}

function buildRodentSuiteVisual({ data, service, reports, commercialMode }) {
  const sig = combinedServiceSignature(data, service);
  const subtype = detectRodentSubtype(sig, reports, data.stationMap);
  const entryPoints = sanitizeStringList(findFieldValues(reports, ['entry_points_addressed', 'entry_points_found']), { commercialMode });
  const materials = sanitizeStringList(findFieldValues(reports, ['exclusion_materials']), { commercialMode, limit: 6 });
  const rawWork = findFieldValues(reports, ['exclusion_work_completed', 'sanitation_work_completed', 'sanitation_areas']);
  const workCompleted = sanitizeStringList(rawWork, { commercialMode, limit: 6 });
  const remainingConcerns = sanitizeStringList(
    findFieldValues(reports, ['remaining_concerns', 'sanitation_limitations']),
    { commercialMode, limit: 4 },
  ).filter((item) => !isClearConcernItem(item));

  const clean = (t, fb) => sanitizeSpecialtyText(t, { fallback: fb, commercialMode });

  if (subtype === 'exclusion') {
    if (!hasActiveExclusionWork(rawWork, workCompleted, sig)) {
      return {
        family: 'rodent_suite',
        subtype: 'exclusion',
        inspectionOnly: true,
        eyebrow: 'Rodent Exclusion Inspection',
        title: 'Structural Entry-Point Review',
        subtitle: clean(
          'Structural inspection documented property conditions without seal or repair work on this visit.',
          'Structural inspection documented facility conditions without repair work on this visit.',
        ),
        entryPoints,
        materials: [],
        workCompleted,
        remainingConcerns,
        guaranteeBadge: null,
        scopeNote: 'Inspection only — no structural exclusion repairs were completed on this visit.',
      };
    }

    const wholeHome = isWholeHomeExclusionConfirmed({ data, service, reports, workCompleted });
    return {
      family: 'rodent_suite',
      subtype: 'exclusion',
      inspectionOnly: false,
      eyebrow: 'Rodent Exclusion Protection',
      title: 'Structural Entry-Point Seal Status',
      subtitle: clean(
        entryPoints.length
          ? `${entryPoints.length} entry zone${entryPoints.length === 1 ? '' : 's'} reinforced to reduce rodent access.`
          : 'Targeted structural exclusion work documented on this visit.',
        'Structural exclusion work documented on this visit.',
      ),
      entryPoints,
      materials,
      workCompleted,
      remainingConcerns,
      guaranteeBadge: wholeHome
        ? {
          active: true,
          label: clean('1-Year Exclusion Warranty', '1-Year Facility Exclusion Warranty'),
          detail: clean(
            'Covers confirmed whole-home exclusion seals documented on this service.',
            'Covers confirmed full-facility exclusion seals documented on this service.',
          ),
        }
        : null,
      scopeNote: wholeHome ? null : 'Targeted spot seals are warranted strictly for the documented repair area.',
    };
  }

  if (subtype === 'sanitation') {
    return buildRodentSanitationVisual({ reports, workCompleted, remainingConcerns, clean });
  }

  return {
    family: 'rodent_suite',
    subtype: 'trapping',
    eyebrow: 'Rodent Monitoring Program',
    title: 'Station & Trap Check Overview',
    subtitle: 'Check-based rodent activity monitoring without unverified removal claims.',
    entryPoints,
    materials: [],
    workCompleted,
    remainingConcerns,
    ...buildRodentTrappingStats({ stationMap: data.stationMap, reports, commercialMode }),
  };
}

function formatMistTimeLabel(raw) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(raw || '').trim());
  if (!match) return null;
  const hour24 = Number(match[1]);
  const minute = match[2];
  const suffix = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minute} ${suffix}`;
}

function pickNumber(...candidates) {
  for (const raw of candidates) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function buildWavesMisterVisual({ data, service, mistingCalibration, commercialMode }) {
  const mistingMeta = mistingCalibration || data?.mistingSystem || service?.misting_calibration || {};
  const levelRaw = Number(mistingMeta.tankLevelPct);
  const hasTankLevel = Number.isFinite(levelRaw) && levelRaw >= 0 && levelRaw <= 100;
  const tankGallons = pickNumber(mistingMeta.tankGallons, mistingMeta.tank_gallons);
  const rawTimes = Array.isArray(mistingMeta.mistTimes)
    ? mistingMeta.mistTimes
    : (Array.isArray(mistingMeta.mist_times) ? mistingMeta.mist_times : []);
  const scheduleLabels = rawTimes.map(formatMistTimeLabel).filter(Boolean);
  const nozzleCount = pickNumber(mistingMeta.nozzleCount, mistingMeta.nozzle_count);
  const zoneLabels = sanitizeStringList(
    Array.isArray(mistingMeta.zones) && mistingMeta.zones.length
      ? mistingMeta.zones
      : (Array.isArray(data?.zones) ? data.zones.map((z) => z?.name) : []),
    { commercialMode, limit: 6 },
  );
  const neutralTankLabel = tankGallons
    ? `${Math.round(tankGallons)}-Gallon Calibrated Tank`
    : 'Reservoir Check Scheduled';

  return {
    family: 'waves_mister',
    subtype: /install/i.test(combinedServiceSignature(data, service)) ? 'install' : 'service',
    eyebrow: 'Waves Mister System',
    title: 'Automated Reservoir & Nozzle Circuit',
    subtitle: sanitizeSpecialtyText(
      'Automated yard barrier nozzle and reservoir checks for your perimeter misting circuit.',
      { fallback: 'Automated perimeter misting circuit documented on this visit.', commercialMode },
    ),
    tankLevelPct: hasTankLevel ? Math.round(levelRaw) : null,
    tankGallons: tankGallons ? Math.round(tankGallons) : null,
    tankStatusLabel: hasTankLevel ? `${Math.round(levelRaw)}% Reservoir Fill` : neutralTankLabel,
    nozzleCount: nozzleCount ? Math.round(nozzleCount) : null,
    scheduleLabels,
    zoneLabels,
  };
}

function isWholeHomeBedBugConfirmed({ data, service }) {
  const scopeText = [
    service?.service_type,
    service?.service_key,
    data?.serviceType,
    service?.structured_notes?.scopeLabel,
  ].filter(Boolean).join(' ');
  if (SPOT_OR_INSPECT_BED_BUG_RE.test(scopeText)) return false;
  return WHOLE_HOME_BED_BUG_RE.test(scopeText);
}

function isBedBugInspectionOnly(methods, rawWork) {
  const inspectionMethod = methods.some((m) => /inspection\s*\/\s*monitoring\s*only|\binspection\s*only\b/i.test(m));
  if (!inspectionMethod) return false;
  return !rawWork.some((w) => /treatment|dust|steam|vacuum|install/i.test(String(w || '')));
}

function buildBedBugVisual({ data, service, reports, commercialMode }) {
  const methods = sanitizeStringList(findFieldValues(reports, ['treatment_method']), { commercialMode, limit: 2 });
  const rawWork = findFieldValues(reports, ['work_completed']);
  const treatedAreas = sanitizeStringList(
    findFieldValues(reports, ['areas_treated', 'rooms_treated']),
    { commercialMode, limit: 6 },
  );
  const prepItems = sanitizeStringList(findFieldValues(reports, ['customer_prep']), { commercialMode, limit: 6 });
  const prepStatus = sanitizeSpecialtyText(
    findFieldValues(reports, ['prep_status'])[0] || '',
    { fallback: '', commercialMode },
  );
  const inspectionOnly = isBedBugInspectionOnly(methods, rawWork);
  const wholeHome = !inspectionOnly && isWholeHomeBedBugConfirmed({ data, service });
  const clean = (t, fb) => sanitizeSpecialtyText(t, { fallback: fb, commercialMode });

  if (inspectionOnly) {
    return {
      family: 'bed_bug',
      inspectionOnly: true,
      eyebrow: 'Bed Bug Inspection Review',
      title: 'Inspection & Monitoring Walkthrough',
      subtitle: clean(
        'Visual inspection and monitoring documented without treatment application on this visit.',
        'Visual inspection documented without treatment application on this visit.',
      ),
      methodLabel: methods[0] || 'Inspection / monitoring only',
      treatedAreas,
      prepStatus: prepStatus || null,
      checklist: prepItems,
      guaranteeBadge: null,
      stages: [
        {
          id: 'day1',
          dayLabel: 'Today',
          title: 'Visual Inspection',
          summary: clean('Accessible sleeping and seating areas inspected with monitoring noted.', 'Accessible areas inspected with monitoring noted.'),
        },
        {
          id: 'day14',
          dayLabel: 'Follow-Up',
          title: 'Preparation & Review',
          summary: clean('Complete listed preparation steps before any scheduled treatment visit.', 'Complete listed preparation steps before scheduled follow-up.'),
        },
        {
          id: 'day21',
          dayLabel: 'Day 21',
          title: 'Re-Evaluation Check',
          summary: clean('Verification inspection checks documented zones for recurring signs.', 'Verification inspection checks documented zones.'),
        },
      ],
    };
  }

  return {
    family: 'bed_bug',
    inspectionOnly: false,
    eyebrow: '21-Day Bed Bug Protocol',
    title: 'Three-Stage Bed Bug Lifecycle Timeline',
    subtitle: clean(
      'Interactive treatment cycle tracking from initial knockdown through day-21 verification.',
      'Treatment cycle tracking from initial knockdown through verification.',
    ),
    methodLabel: methods[0] || 'Targeted Bed Bug Protocol',
    treatedAreas,
    prepStatus: prepStatus || null,
    checklist: prepItems,
    guaranteeBadge: wholeHome
      ? {
        active: true,
        label: clean('Whole-Home Bed Bug Coverage', 'Full-Facility Bed Bug Coverage'),
        detail: clean(
          'Applies when all rooms complete protocol and follow-up check.',
          'Applies when all treated rooms complete protocol and follow-up check.',
        ),
      }
      : null,
    stages: [
      {
        id: 'day1',
        dayLabel: 'Day 1',
        title: 'Initial Treatment',
        summary: clean(
          methods[0] ? `${methods[0]} applied across documented sleeping and resting zones.` : 'Initial treatment completed in documented zones.',
          'Initial treatment completed in documented zones.',
        ),
      },
      {
        id: 'day14',
        dayLabel: 'Days 10–14',
        title: 'Egg Hatch & Follow-Up',
        summary: clean(
          'Scheduled follow-up targets newly emerged nymphs before reproduction occurs.',
          'Scheduled follow-up addresses newly emerged activity.',
        ),
      },
      {
        id: 'day21',
        dayLabel: 'Day 21',
        title: 'Final Clearance Check',
        summary: clean(
          'Verification inspection confirms treated zones show no recurring activity.',
          'Verification inspection reviews treated zones.',
        ),
      },
    ],
  };
}

function hasGrowthRegulatorEvidence(treatments, data) {
  if (treatments.some((t) => /growth regulator|\bigr\b/i.test(String(t || '')))) return true;
  const apps = Array.isArray(data?.applications) ? data.applications : [];
  return apps.some((app) => {
    const label = `${app?.product?.name || ''} ${app?.product?.active_ingredient || ''}`;
    return /\bigr\b|growth regulator|methoprene|pyriproxyfen|nyguard|precor|tekko|archer/i.test(label);
  });
}

function buildFleaVisual({ data, reports, commercialMode }) {
  const treatedAreas = sanitizeStringList(findFieldValues(reports, ['areas_treated']), { commercialMode, limit: 6 });
  const rawTreatments = findFieldValues(reports, ['treatment_completed']);
  const hasInspectionFlag = rawTreatments.some((t) => /^inspection only$/i.test(String(t || '').trim()));
  const hasTreatmentItem = rawTreatments.some((t) => !/^(?:inspection only|none|n\/?a)$/i.test(String(t || '').trim()));
  const inspectionOnly = hasInspectionFlag && !hasTreatmentItem;
  const hasIgr = !inspectionOnly && hasGrowthRegulatorEvidence(rawTreatments, data);
  const checklist = sanitizeStringList(
    findFieldValues(reports, ['customer_prep', 'contributing_conditions']),
    { commercialMode, limit: 6 },
  );
  const clean = (t, fb) => sanitizeSpecialtyText(t, { fallback: fb, commercialMode });

  const firstStage = inspectionOnly
    ? {
      id: 'today',
      dayLabel: 'Today',
      title: 'Inspection & Assessment',
      summary: clean(
        'Visual flea inspection documented without product application on this visit.',
        'Visual flea inspection documented without product application.',
      ),
    }
    : {
      id: 'today',
      dayLabel: 'Today',
      title: hasIgr ? 'Adult Knockdown & IGR' : 'Flea Control Application',
      summary: hasIgr
        ? clean(
          'Fast adult control paired with an insect growth regulator stops egg and larval development.',
          'Initial control paired with a growth regulator stops development.',
        )
        : clean(
          'Targeted flea treatment applied across documented interior and exterior resting areas.',
          'Targeted flea treatment applied across documented facility areas.',
        ),
    };

  return {
    family: 'flea',
    inspectionOnly,
    eyebrow: inspectionOnly ? 'Flea Inspection Review' : 'Flea Lifecycle Break',
    title: inspectionOnly ? 'Inspection & Readiness Timeline' : 'Adult, Pupae & Follow-Up Emergence Curve',
    subtitle: clean(
      'Coordinated treatment plus daily vacuuming breaks the dormant cocoon cycle.',
      'Coordinated treatment and facility cleaning break the dormant cocoon cycle.',
    ),
    treatedAreas,
    checklist,
    stages: [
      firstStage,
      {
        id: 'days7_14',
        dayLabel: 'Days 7–14',
        title: 'Pupae Emergence Window',
        summary: clean(
          'Warmth and daily vacuuming vibrate dormant cocoons open so emerging fleas contact treated surfaces.',
          'Daily vacuuming encourages dormant pupae emergence across treated surfaces.',
        ),
      },
      {
        id: 'days14_21',
        dayLabel: 'Days 14–21',
        title: 'Readiness & Verification',
        summary: commercialMode
          ? 'Ongoing facility cleaning and exterior maintenance support treated zones.'
          : clean(
            'Veterinary pet care and consistent vacuuming support living spaces and shaded yards.',
            'Ongoing facility cleaning and exterior maintenance support treated zones.',
          ),
      },
    ],
  };
}

function detectPhase4AFamily(data, service, reports) {
  const sig = combinedServiceSignature(data, service);
  if (MISTING_SERVICE_RE.test(sig)) return 'waves_mister';
  if (reports.some((r) => r.type === 'bed_bug') || /\bbed[\s_-]*bug\b/i.test(sig)) return 'bed_bug';
  if (reports.some((r) => r.type === 'flea') || /\bflea\b/i.test(sig)) return 'flea';
  if (reports.some((r) => r.type === 'rodent_inspection') || /\brodent[\s_-]*inspection\b/i.test(sig)) {
    return null;
  }
  if (
    reports.some((r) => /^rodent_(?:exclusion|trapping|bait_station|sanitation)$/.test(String(r.type || '')))
    || data?.serviceLine === 'rodent'
    || /\brodent[\s_-]*(?:exclusion|trapping|sanitation|bait)\b/i.test(sig)
  ) {
    return 'rodent_suite';
  }
  return null;
}

async function resolveMistingPropertyId(knex, service) {
  if (service.property_id) return service.property_id;
  if (service.scheduled_service_id) {
    const ss = await knex('scheduled_services').where({ id: service.scheduled_service_id }).first('property_id');
    if (ss?.property_id) return ss.property_id;
  }
  const props = await knex('customer_properties').where({ customer_id: service.customer_id, active: true }).select('id');
  return Array.isArray(props) && props.length === 1 ? props[0].id : null;
}

async function resolveMistingCalibrationForReport(knex, { data, service, mode = 'live', preview = false } = {}) {
  if (mode !== 'live' || preview || !knex || !service?.customer_id) return null;
  const sig = combinedServiceSignature(data, service);
  if (!MISTING_SERVICE_RE.test(sig) || MISTING_RIDER_RE.test(sig)) return null;
  try {
    const propertyId = await resolveMistingPropertyId(knex, service);
    if (!propertyId) return null;
    const { currentCalibration, toCalibration } = require('../misting-records');
    const row = await currentCalibration(knex, service.customer_id, propertyId);
    return row ? toCalibration(row) : null;
  } catch {
    return null;
  }
}

/**
 * Build Phase 4A/4B structured living visual payload (`data.specialtyVisualV2`),
 * returning `null` for non-live, preview, WDO/Pre-Slab, Mister Refill/Design,
 * and Core 6 V2 dashboard reports.
 */
function buildSpecialtyVisualV2({
  data = {},
  service = null,
  mode = 'live',
  preview = false,
  commercialPartner = null,
  mistingCalibration = null,
} = {}) {
  if (!isSpecialtyEligible({ data, service, mode, preview })) return null;
  const reports = collectTypedReports(data);
  const commercialMode = Boolean(commercialPartner?.enabled);
  const phase4AFamily = detectPhase4AFamily(data, service, reports);
  if (phase4AFamily) {
    const builders = {
      rodent_suite: () => buildRodentSuiteVisual({ data, service, reports, commercialMode }),
      waves_mister: () => buildWavesMisterVisual({ data, service, mistingCalibration, commercialMode }),
      bed_bug: () => buildBedBugVisual({ data, service, reports, commercialMode }),
      flea: () => buildFleaVisual({ data, reports, commercialMode }),
    };
    return builders[phase4AFamily] ? builders[phase4AFamily]() : null;
  }

  const phase4BFamily = detectPhase4BFamily(data, service, reports, combinedServiceSignature);
  if (!phase4BFamily) return null;
  return buildPhase4BVisual(
    phase4BFamily,
    { data, service, reports, commercialMode },
    { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList },
  );
}

module.exports = {
  sanitizeSpecialtyText,
  detectPhase4AFamily,
  resolveMistingCalibrationForReport,
  buildSpecialtyVisualV2,
};
