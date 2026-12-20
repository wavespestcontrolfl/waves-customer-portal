// Scope and closeout only. Sources: shared/specialty-service-closeouts.json,
// estimator-pricing-field-requirements §15, project-types, completion-lane-registry,
// mosquito_misting and service catalog migrations 20260808080000, 20260924000020, 20261102070000.
const treatment = 'For applications, follow the booked treatment and approved product label.';
const checklist = (category, scope, steps, closeout) => ({ category, scope, steps, closeout });

const guides = {
  dethatching: checklist('lawn_care', 'Confirm grass type and quoted cleanup.',
    ['Walk the quoted areas. Mark thin turf and heavy thatch.',
      'Complete the agreed passes. Remove or gather debris as quoted.'],
    'Record areas completed, debris handling and any skipped work.'),
  plugging: checklist('lawn_care', 'Confirm plug spacing and area on the quote.',
    ['Walk bare and thin patches. Check access.',
      'Install plugs at the agreed spacing and water them in.'],
    'Record spacing, areas planted and any changes.'),
  top_dressing: checklist('lawn_care', 'Check the quoted area, sand depth and delivery access.',
    ['Walk the lawn. Note slopes and drainage issues.',
      'Confirm the delivery and spread sand to the quoted depth.'],
    'Photograph the work. Record actual depth and areas covered.'),
  lawn_soil_test: checklist('lawn_care', 'Collect one sample for the UF/IFAS soil lab.',
    ['Collect 10 to 15 cores from the top 4 inches across the lawn.',
      'Combine the cores. Bag 1 pint and label it for the standard test (SL136).'],
    'Photograph the labeled bag. Note turf concerns and return the sample to the office.'),
  mosquito_misting_system: checklist('mosquito', 'Design consultation only. Do not install, refill, or apply products.',
    ['Walk the property. Sketch the cabinet, tubing runs and nozzle locations.',
      'Check power, water, access and HOA requirements. Mark areas to avoid.'],
    'Send the layout, photos, measurements and nozzle count to the office for the quote.'),
  new_customer_inspection: checklist('inspection', 'Confirm the customer’s concerns and requested areas.',
    ['Walk accessible areas. Check entry points, moisture and pest activity.',
      'Photograph findings and note access limits.'],
    'Record findings and recommended services on the inspection form.'),
  pest_inspection: checklist('inspection', 'Confirm the reason for the pest inspection.',
    ['Check accessible areas. Separate current activity from old evidence.',
      'Photograph entry points, pest evidence and problem areas.'],
    'Record findings, access limits and recommendations on the inspection form.'),
  waveguard_initial_setup: checklist('specialty', treatment,
    ['Check the services included in the WaveGuard order.',
      'Walk the property. Photograph problem areas and note access limits.'],
    'Record initial conditions and setup notes on the project.'),
  lawn_pest_knockdown: checklist('lawn_care', treatment,
    ['Identify turf type and affected areas. Check for pest activity, irrigation issues and mowing stress.',
      'Photograph damage and evidence of pests.'],
    'Record findings and recommendations on the One-Time Lawn Treatment form.'),
};

function matchFieldChecklist(serviceKey, category, visit) {
  if (!Object.hasOwn(guides, serviceKey)) return null;
  const spec = guides[serviceKey];
  if (spec.category !== category || (visit != null && String(visit) !== '1')) return null;
  return {
    programKey: 'field_checklist',
    program: { name: 'Field checklist', safety_rules: [spec.scope] },
    step: { visit: 1, visit_type: 'Field checklist', primary: spec.steps.join('\n'), secondary: spec.closeout },
  };
}

module.exports = { FIELD_CHECKLIST_KEYS: Object.freeze(Object.keys(guides)), matchFieldChecklist };
