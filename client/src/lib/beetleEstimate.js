// Powderpost beetles on the estimate form. What is infested picks the treatment and the price on the server
// (server/services/pricing-engine/powderpost-beetle.js); this file only says what to ask.
export const BEETLE_ITEM_OPTIONS = [
  { value: '', label: 'Choose' },
  { value: 'bare_floor', label: 'Bare wood floor' },
  { value: 'open_walls', label: 'Open wall framing' },
  { value: 'finished_trim', label: 'Finished trim or built-ins' },
  { value: 'finished_floor', label: 'Finished wood floor' },
  { value: 'furniture', label: 'Furniture' },
  { value: 'concealed', label: 'Behind drywall or thick beams' },
];

export const BEETLE_FLOOR_OPTIONS = [
  { value: '', label: 'Choose' },
  { value: 'raised', label: 'Raised floor' },
  { value: 'slab', label: 'Concrete slab' },
];

// No default for what is infested: an unanswered question goes to the server as a quote, never as a guess.
export const BEETLE_DEFAULTS = {
  beetleItem: '', beetleFloorBase: '', beetleAreaSqFt: '', beetleWallLinearFt: '', beetleWallHeightFt: '8',
  beetleReplacementCost: '', beetleSubcontractCost: '', beetlePriceReviewed: false,
};

export function beetleFieldsFor(form) {
  const item = form.beetleItem;
  const heat = item === 'finished_trim' || (item === 'finished_floor' && form.beetleFloorBase === 'raised');
  return {
    floorBase: item === 'finished_floor',
    area: item === 'bare_floor' || heat,
    walls: item === 'open_walls',
    vendorCost: item === 'furniture',
    review: heat,
  };
}

// Bare wood is priced as a Bora-Care line; everything else has its own.
export const beetleSoldAsBoraCare = (form) => ['bare_floor', 'open_walls'].includes(form.beetleItem);

export const beetleRequestOptions = (form) => (form.svcBeetle
  ? Object.fromEntries(Object.keys(BEETLE_DEFAULTS).map((key) => [key, form[key]]))
  : {});

// The quick estimate asks these one at a time.
export const BEETLE_QUESTIONS = [
  { field: 'beetleItem', label: 'What are the beetles in?', options: BEETLE_ITEM_OPTIONS.slice(1) },
  { field: 'beetleFloorBase', label: 'What is under the floor?', options: BEETLE_FLOOR_OPTIONS.slice(1), when: (form) => beetleFieldsFor(form).floorBase },
  { field: 'beetleAreaSqFt', label: 'How many sq ft is the room?', number: true, when: (form) => beetleFieldsFor(form).area },
  { field: 'beetleWallLinearFt', label: 'How many ft of wall?', number: true, when: (form) => beetleFieldsFor(form).walls },
  { field: 'beetleReplacementCost', label: 'What would it cost to replace the furniture?', number: true, when: (form) => beetleFieldsFor(form).vendorCost },
];
