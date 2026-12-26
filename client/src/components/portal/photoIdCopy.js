// =========================================================================
// Fixed, client-owned copy + config for the lawn / tree-shrub / palm Photo
// ID workup (L5 — renders only when the server sends `data.v2.kind ===
// "workup"`, per PLANT-ENGINE-CONTRACT.md §6.7, and the guided
// shots per lawn-ts-photo-id-scope-20260927.md §5).
//
// Everything exported here is either:
//   - the photo tips for the capture flow, or
//   - one of the small set of FIXED section headings / phrase templates the
//     scope and contract name explicitly for the workup card.
// Every other string the workup card renders is payload text from the
// server's `v2` object, rendered verbatim — never composed here.
// =========================================================================

// The type picker's subject value is what the sheet tracks as `selectedType`
// (pest | lawn | tree_shrub | palm). `palm` is its own subject (scope §5,
// decision 7) but still POSTs to the existing `/api/photo-id/tree_shrub`
// route — there is no `/api/photo-id/palm` endpoint.
export const SUBJECT_ROUTE_TYPE = { pest: 'pest', lawn: 'lawn', tree_shrub: 'tree_shrub', palm: 'tree_shrub' };

// The `subject` field sent in the POST body for the plant engine (contract
// §2: 'lawn' | 'tree_shrub' | 'palm'). Pest carries no subject field.
export const SUBJECT_BODY_VALUE = { lawn: 'lawn', tree_shrub: 'tree_shrub', palm: 'palm' };

// Guided three shots (scope §5 table) — role hints shown above the photo
// slots. Capture mechanics (camera hand-off, HEIC transcode, retake) are
// unchanged; these are labels only, not separate upload slots.
export const GUIDED_SHOT_LABELS = {
  lawn: [
    'The whole spot from standing height, with a tree or driveway in view',
    'The edge where good grass meets bad, from about 3 feet away',
    'Up close, next to a coin: one blade, or a pulled-up piece with its roots',
  ],
  tree_shrub: [
    'The whole plant',
    'The top of a leaf, in the shade of your hand',
    'Under the leaf, or the stem or bark, where it looks wrong',
  ],
  palm: [
    'The whole palm',
    'The oldest fronds, at the bottom',
    'The newest fronds at the top. If the trunk base is soft, cracked or has a growth on it, show that too',
  ],
};

// ---- Workup card fixed copy (PLANT-ENGINE-CONTRACT.md §6.2, §6.5) --------

export const LOCAL_FIT_LABELS = {
  peak_season: 'Peak season',
  fits_watering: 'Fits your watering',
  fits_application: 'Fits a recent application',
  fits_light: 'Fits the light',
  fits_new_planting: 'Fits a new planting',
  fits_fronds: 'Fits which fronds',
};

// Outcome chip: only ever rendered for these two outcomes (§6.7 rule 4 /
// scope §11 no-cure honesty) — every other outcome value renders no chip.
export const OUTCOME_CHIP_LABEL = { no_cure: 'Cannot be cured', regulated: 'Regulated' };

// subject.weeds[].wording -> the phrase used in "Also spotted: {name} — {phrase}".
export const WEED_WORDING_PHRASE = { pretty_sure: "we're pretty sure", likely: 'likely' };

export const FIELD_TEST_TECHNICIAN_LINE = 'or a technician checks it on your next visit.';

// The workup's named subject plant (Codex #5250 r4): the grass on file for
// the account, or the plant the photo named, with the photo's wording.
export function subjectPlantChipText(plant, subjectType) {
  const noun = subjectType === 'lawn' ? 'Grass' : 'Plant';
  if (plant.source === 'account') return `${noun} on file: ${plant.common_name}`;
  const phrase = WEED_WORDING_PHRASE[plant.wording];
  return `${noun}: ${plant.common_name}${phrase ? ` — ${phrase}` : ''}`;
}

// evidence.chips readable phrases: the answers saved with older
// identifications, from when the photos step asked questions (assignment: "Evidence we have (photo
// count + chips as readable phrases)"). Only chip keys/values this table
// defines are ever rendered — an unrecognized key or value is skipped
// rather than guessed at.
export const EVIDENCE_CHIP_PHRASES = {
  watering_days: { 0: 'Not watered', 1: 'Watered 1 day/week', 2: 'Watered 2 days/week', 3: 'Watered 3+ days/week' },
  recent_application: {
    fertilizer: 'Fertilizer applied in the last 2 weeks',
    weed_control: 'Weed control applied in the last 2 weeks',
    insect_control: 'Insect control applied in the last 2 weeks',
    none: 'No application in the last 2 weeks',
    not_sure: 'Not sure about a recent application',
  },
  onset: { days: 'Started days ago', weeks: 'Started weeks ago', months: 'Started months ago' },
  spreading: { true: 'Spreading', false: 'Not spreading' },
  light: { full_sun: 'Full sun', part_shade: 'Part shade', shade: 'Shade' },
  pets: { true: 'Pets use this area', false: "Pets don't use this area" },
  watering: { irrigation: 'Watered by irrigation', hand: 'Watered by hand', rain: 'Watered by rain only' },
  recently_planted: { true: 'Recently planted', false: 'Not recently planted' },
  where_started: { whole: 'Started over the whole plant', one_side: 'Started on one side', lower: 'Started low', top: 'Started at the top' },
  fronds: { oldest: 'Oldest fronds', newest: 'Newest fronds', all: 'All fronds', spear: 'The spear' },
  fruit_dropping: { true: 'Fruit dropping early', false: 'No early fruit drop' },
};

export function evidenceChipPhrase(key, value) {
  const table = EVIDENCE_CHIP_PHRASES[key];
  if (!table) return null;
  const phrase = table[value];
  return phrase || null;
}
