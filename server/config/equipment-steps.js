/**
 * How to run a piece of equipment, by its key in visit-gear.js (Tank #2's pump is on the pre-treat card, pretreat-card.js). The Brief and the SOP open it from the equipment's picture (owner 2026-12-28).
 *
 * Only the maker's own instructions and our own settings. What no manual we hold says is left out, so the mist blower and the hand
 * spreader have no page yet. A setting reads "Not tested" until the owner has tested that sprayer.
 *
 * Sources: Honda GX120/160/200 owner's manual 37Z4V600 pages 4 to 6; Udor's diaphragm pump manual (KAPPA-43 copy, sections 5 to 8);
 * FlowZone Typhoon 2.5 and 3 operation guides (FZVAAK-2.5, FZVAAK-3); B&G sprayer manual rev 5/10; LESCO rotary spreader manual.
 * The pressure limits of the gun and the KAPPA-18 are on their Equipment rows (20261227220000).
 */
const NOT_TESTED = 'Not tested';
const settings = (rows) => ({ title: 'Settings', rows });
const lines = (title, ...items) => ({ title, lines: items });
const steps = (title, ...items) => ({ title, lines: items, ordered: true });

const PUMP_CLEAN = steps('Clean', 'Run clean water through the pump for several minutes.', 'Never leave spray mix in the pump.');

const backpack = (safety, clean) => [
  settings([['Pressure knob', NOT_TESTED], ['Flow with your tip', NOT_TESTED]]),
  lines('Safety', ...safety, 'Take the battery out before you work on the sprayer.'),
  steps('Start', 'Check the hose, tank and knob for leaks and cracks.', 'Put in a charged battery.', 'Pour the mix through the tank strainer.', 'Close the tank lid tight.', 'Push the nozzle in until the collar locks.'),
  steps('Spray', 'Turn the knob to your pressure.', 'Squeeze the trigger.', 'If it stops, let go of the trigger and squeeze again. If it still stops, charge the battery.'),
  steps('Clean', ...clean, 'Rinse the tank with warm, soapy water.', 'Spray fresh water through it for 3 to 5 minutes.', 'Take the gun off and let the hose drain.', 'Clear the nozzle and dry the tank.'),
  steps('Shut down', 'Turn the knob off and take the battery out.', 'Keep it dry and out of the sun.'),
];

const EQUIPMENT_STEPS = {
  lawn_rig: [
    settings([['Tip', 'Yellow, 2 gal/min'], ['Pressure while spraying', NOT_TESTED], ['Walk time, 1,000 sq ft', NOT_TESTED]]),
    lines('Safety', 'Run it outside only. The exhaust can kill.', 'Never start it with pressure on.', 'Never go over 200 PSI, the gun’s limit.'),
    steps('Start', 'Check the gas, engine oil and pump oil.', 'Look for leaks and worn hoses.', 'Turn the pump pressure to 0.', 'Turn the fuel on. If the engine is cold, close the choke.',
      'Set the throttle one-third up. Turn the switch on.', 'Pull the cord until it feels tight, then pull hard.', 'Open the choke as it warms up.', 'Let the pump run 10 seconds.'),
    steps('Spray', 'Raise the throttle to your spraying speed.', 'Hold the gun open and set the pressure.', 'If the pressure drops, check the tip first. Do not turn the pressure up.'),
    PUMP_CLEAN,
    steps('Shut down', 'Turn the pump pressure to 0.', 'Move the throttle to low.', 'Turn the switch off, then the fuel off.'),
  ],
  tank_2_pump: [
    settings([['Pressure at the pump', NOT_TESTED]]),
    lines('Safety', 'Never start it with pressure on.', 'Never go over 150 PSI, the pump’s limit.'),
    steps('Start', 'Check the pump oil.', 'Look for leaks and worn hoses.', 'Turn the pump pressure to 0.', 'Let the pump run 10 seconds.'),
    steps('Spray', 'Hold the gun open and set the pressure.', 'If the pressure drops, check the tip first. Do not turn the pressure up.'),
    PUMP_CLEAN,
    steps('Shut down', 'Turn the pump pressure to 0.', 'Turn the pump off.'),
  ],
  weed_backpack: backpack(['Weed killer only.'], ['Follow the cleaning steps on the weed killer’s label.']),
  backpack_sprayer: backpack(['Never put lawn weed killer in it.'], []),
  bg_sprayer: [
    lines('Safety', 'Never pump it over 50 PSI.', 'Never store or drive with pressure in the tank.', 'Never change the tip pattern while you squeeze the trigger.'),
    steps('Start', 'Check the hose, tank gasket, valve and tip.', 'Add half the water, then the product, then the rest of the water.', 'Tighten the cap until snug.',
      'Push the handle down and turn it left to unlock it.', 'Pump to your pressure, then lock the handle.'),
    steps('Clean', 'Rinse the tank with clean water.', 'Pump it up and spray clean water through the hose and valve.', 'Clean the filter where the hose meets the valve.', 'Never use bleach, ammonia or a metal pick.'),
    steps('Shut down', 'Keep the tank upright.', 'Open the cap slowly to let the air out.'),
  ],
  push_spreader: [
    steps('Start', 'Close the lever before you fill the hopper.', 'Keep the screen in the hopper.', 'Set the rate for this product.'),
    steps('Spread', 'Start walking, then open the lever.', 'Hold the handle so the spinner stays level.', 'Close the lever before you stop walking.'),
    steps('Clean', 'Empty it after each use.', 'Wash it and let it dry.', 'Keep the spinner clean.', 'Grease the fittings and oil the moving parts.'),
  ],
};

module.exports = { EQUIPMENT_STEPS };
