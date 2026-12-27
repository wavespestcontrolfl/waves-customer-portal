'use strict';
// What each kind of visit is filmed or photographed for (GATE_VISIT_CAPTURE).
//
// `video`: a lap can be filmed; the others take photos only. `program`: the found places can go on the home's map as this
// kind of pin (termite_stations.program). `places`: what one place is. `slots`: the sheet's own named photos, which the
// best pictures fill. `look`: what the note should cover.
const slot = (key, about) => ({ key, about });

const WORK = Object.freeze({
  trapping: {
    video: true, program: 'trapping', slots: [slot('trapping_signs', 'droppings, gnawing, rub marks or a gap rodents use')], places: 'a rodent trap the technician set',
    look: 'which rodent, droppings, gnawing, rub marks, ways in, and where the traps are',
  },
  rodent_stations: {
    video: true, program: 'rodent', places: 'a rodent bait station outside the home',
    look: 'bait eaten, damage to a station, and signs of rodents near it',
  },
  termite_stations: {
    video: true, program: 'termite', places: 'an in-ground termite bait station',
    look: 'termite activity, bait eaten, and anything covering a station',
  },
  exclusion: {
    video: true, places: 'a gap or way in for rodents, open or sealed',
    look: 'each way in, what it was sealed with, and any still open',
  },
  termite_treatment: {
    slots: [
      slot('termite_before', 'the area before it was treated'),
      slot('termite_after', 'the finished work'),
      slot('termite_notice', 'the paper treatment notice where it was posted'),
    ],
    look: 'termite signs, damage, and the spots treated',
  },
  lawn: {
    video: true, slots: [
      slot('front', 'the whole front lawn, taken from the street or driveway'),
      slot('close_up', 'the grass blades from close up'),
      slot('trouble', 'the worst looking spot, only when something looks wrong'),
    ],
    look: 'color, thin or bare spots, weeds, insects, disease, watering and mowing',
  },
  tree_shrub: {
    video: true, slots: [
      slot('front_beds', 'the whole front bed line'),
      slot('whole_palm', 'one palm top to bottom, or another feature tree or shrub'),
      slot('leaf_close_up', 'a leaf, frond or plant with a problem, only when something looks wrong'),
    ],
    look: 'leaf and frond color, insects, disease, and plants that need care',
  },
  termite_inspection: {
    slots: [
      slot('inspection_outside', 'the slab edge or an outside wall'),
      slot('inspection_inside', 'a garage wall, plumbing or attic'),
      slot('inspection_found', 'mud tubes, damage or termites'),
    ],
    look: 'mud tubes, damage, live termites, moisture, and what could not be reached',
  },
  mosquito: {
    slots: [
      slot('mosquito_treated', 'the shrubs or shade that were sprayed'),
      slot('mosquito_water', 'standing water or a place mosquitoes rest'),
      slot('mosquito_other', 'anything else worth showing'),
    ],
    look: 'standing water, shaded resting spots, and what was treated',
  },
  general: {
    look: 'pests, signs of pests, conditions that attract them, and what was treated',
  },
});

const workOf = (name) => (Object.hasOwn(WORK, name) ? WORK[name] : null);

module.exports = { WORK, workOf };
