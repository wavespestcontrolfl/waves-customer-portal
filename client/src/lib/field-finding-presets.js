// client/src/lib/field-finding-presets.js
// Neutral observation presets and service choices for the Complete Service "Send an estimate" bar.
// Keep aligned with server/services/field-finding-photo.js (no written termite diagnosis per FL WDO rules).

export const SPOT_FLAG_NOTE_MAX = 300;

export const SPOT_FLAG_CHOICES = [
  { key: 'lawn_care', label: 'Lawn Care' },
  { key: 'mosquito', label: 'Mosquito Control' },
  { key: 'rodent', label: 'Rodent Control' },
  { key: 'termite', label: 'Termite Control' },
  { key: 'pest_control', label: 'Pest Control' },
  { key: 'tree_shrub', label: 'Tree & Shrub' },
  { key: 'other', label: 'Other · office review' },
];

export const FIELD_FINDING_OBSERVATIONS = {
  lawn_care: [
    { key: 'thin_brown_turf', label: 'Thin or brown lawn areas' },
    { key: 'spreading_weeds', label: 'Weeds spreading in lawn' },
    { key: 'stressed_turf', label: 'Patchy or stressed turf' },
  ],
  mosquito: [
    { key: 'shaded_harborage', label: 'Shaded damp mosquito areas' },
    { key: 'standing_water', label: 'Standing water near yard' },
  ],
  rodent: [
    { key: 'rodent_activity', label: 'Possible rodent activity outside' },
    { key: 'entry_gap', label: 'Gap or entry point spotted' },
  ],
  termite: [
    { key: 'wood_moisture_check', label: 'Exterior area to inspect' },
  ],
  pest_control: [
    { key: 'exterior_insect_activity', label: 'Exterior ant or insect trails' },
    { key: 'eaves_webs', label: 'Webs or insect activity around eaves' },
  ],
  tree_shrub: [
    { key: 'stressed_shrubs_palms', label: 'Yellowing or stressed shrubs or palms' },
    { key: 'bed_pest_damage', label: 'Pest activity on beds or palms' },
  ],
  other: [
    { key: 'yard_issue', label: 'Yard area to review' },
  ],
};

export const FIELD_FINDING_GRASS_CHOICES = [
  { key: 'st_augustine', label: 'St. Augustine' },
  { key: 'zoysia', label: 'Zoysia' },
  { key: 'bermuda', label: 'Bermuda' },
  { key: 'bahia', label: 'Bahia' },
  { key: 'not_sure', label: 'Not sure' },
];

export const SPOT_FLAG_LABEL_BY_KEY = Object.fromEntries(SPOT_FLAG_CHOICES.map((c) => [c.key, c.label]));
export const SPOT_FLAG_KEY_SET = new Set(SPOT_FLAG_CHOICES.map((c) => c.key));
export const GRASS_KEY_SET = new Set(FIELD_FINDING_GRASS_CHOICES.map((g) => g.key));
export function observationKeyValid(serviceKey, observationKey) {
  return Boolean(FIELD_FINDING_OBSERVATIONS[serviceKey]?.some((o) => o.key === observationKey));
}
