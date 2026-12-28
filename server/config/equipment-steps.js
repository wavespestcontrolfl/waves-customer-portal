/**
 * How to run a piece of equipment, by its key in visit-gear.js (Tank #2's pump is on the pre-treat card, pretreat-card.js). The Brief and the SOP open it from the equipment's picture (owner 2026-12-28).
 *
 * Only the maker's own instructions and our own settings. What neither says is left out. A setting is left out until the owner has tested that sprayer.
 *
 * Sources: Honda GX120/160/200 owner's manual 37Z4V600 pages 4 to 6; Udor's diaphragm pump manual (KAPPA-43 copy, sections 5 to 8);
 * FlowZone Typhoon 2.5 and 3 operation guides (FZVAAK-2.5, FZVAAK-3); B&G sprayer manual rev 5/10; LESCO rotary spreader manual.
 * Invatech 868: its manual is not online, so the start is the maker's own sticker (photos on invatechitalia.com: 50:1 on the 868's pull
 * start, the start steps on the 868's handle, sharp on the 915), cleaning and storage its maintenance and fogger guides, and the spray
 * steps our mosquito safety rules (protocols.json).
 * LESCO handheld 1235445: no manual is online. Its controls are from the seller's photos, the weighing and passes our spreader-settings.json.
 * Tank #2's pump runs off a Blue Sea battery switch (owner 2026-12-28).
 * The pressure limits of the gun and the KAPPA-18 are on their Equipment rows (20261227220000).
 */
const settings = (rows) => ({ title: 'Settings', rows });
const lines = (title, ...items) => ({ title, lines: items });
const steps = (title, ...items) => ({ title, lines: items, ordered: true });

const PUMP_CLEAN = lines('Clean', 'Run clean water through the pump for several minutes.');

const backpack = (safety, clean) => [
  lines('Safety', ...safety, 'Take the battery out before you work on the sprayer.'),
  steps('Start', 'Check the hose, tank and knob for leaks and cracks.', 'Put in a charged battery.', 'Pour the mix through the tank strainer.', 'Close the tank lid tight.', 'Push the nozzle in until the collar locks.'),
  steps('Spray', 'Turn the knob to your pressure.', 'If it stops, let go of the trigger and squeeze again. If it still stops, charge the battery.'),
  steps('Clean', ...clean, 'Rinse the tank with warm, soapy water.', 'Spray fresh water through it for 3 to 5 minutes.', 'Take the gun off and let the hose drain.', 'Clear the nozzle and dry the tank.'),
  steps('Shut down', 'Turn the knob off and take the battery out.', 'Keep it dry and out of the sun.'),
];

const EQUIPMENT_STEPS = {
  lawn_rig: [
    settings([['Tip', 'Yellow, 2 gal/min']]),
    lines('Safety', 'Run it outside only. The exhaust can kill.', 'Never start it with pressure on.', 'Never go over 200 PSI.'),
    steps('Start', 'Check the gas, engine oil and pump oil.', 'Look for leaks and worn hoses.', 'Turn the pump pressure to 0.', 'Turn the fuel on. If the engine is cold, close the choke.',
      'Set the throttle one-third up. Turn the switch on.', 'Pull the cord until it feels tight, then pull hard.', 'Open the choke as it warms up.', 'Let the pump run 10 seconds.'),
    steps('Spray', 'Raise the throttle to your spraying speed.', 'Hold the gun open and set the pressure.', 'If the pressure drops, check the tip first. Do not turn the pressure up.'),
    PUMP_CLEAN,
    steps('Shut down', 'Turn the pump pressure to 0.', 'Move the throttle to low.', 'Turn the switch off, then the fuel off.'),
  ],
  tank_2_pump: [
    lines('Safety', 'Never start it with pressure on.', 'Never go over 150 PSI.'),
    steps('Start', 'Check the pump oil.', 'Look for leaks and worn hoses.', 'Turn the pump pressure to 0.', 'Turn the red battery switch to On.', 'Let the pump run 10 seconds.'),
    steps('Spray', 'Hold the gun open and set the pressure.', 'If the pressure drops, check the tip first. Do not turn the pressure up.'),
    PUMP_CLEAN,
    steps('Shut down', 'Turn the pump pressure to 0.', 'Turn the red battery switch to Off.'),
  ],
  weed_backpack: backpack(['Weed killer only.'], ['Follow the cleaning steps on the weed killer’s label.']),
  backpack_sprayer: backpack(['Never put lawn weed killer in it.'], []),
  bg_sprayer: [
    lines('Safety', 'Never pump it over 50 PSI.', 'Never store or drive with pressure in the tank.', 'Never change the tip pattern while you squeeze the trigger.', 'Never clean it with bleach, ammonia or a metal pick.'),
    steps('Start', 'Check the hose, tank gasket, valve and tip.', 'Add half the water, then the product, then the rest of the water.', 'Tighten the cap until snug.',
      'Push the handle down and turn it left to unlock it.', 'Pump to your pressure, then lock the handle.'),
    steps('Clean', 'Rinse the tank with clean water.', 'Pump it up and spray clean water through the hose and valve.', 'Clean the filter where the hose meets the valve.'),
    steps('Shut down', 'Keep the tank upright.', 'Open the cap slowly to let the air out.'),
  ],
  mist_blower: [
    settings([['Fuel', 'TruFuel 50:1, add no oil']]),
    lines('Safety', 'Wear eye and ear protection.', 'Wear gloves and goggles when you rinse it.', 'Fill the fuel outside, with the engine off and cool.', 'Do not spray in wind over 10 mph.'),
    steps('Start', 'Close the liquid valve.', 'Slide the switch on the handle up to I.', 'If the engine is cold, press the fuel bulb under the carburetor 10 times.', 'Slide the choke up to Closed. Pull the cord two times only.',
      'Set the choke to Half. Pull until it starts.', 'Let it idle 45 seconds.', 'Slide the choke down to Open.'),
    steps('Spray', 'Set the liquid dial to the middle.', 'Squeeze the throttle, then open the liquid valve.', 'To stop, close the liquid valve, then let go of the throttle.'),
    steps('Clean', 'Empty the tank and rinse it with clean water.', 'Run clean water through it for 1 minute.'),
    steps('Shut down', 'Close the liquid valve.', 'Let go of the throttle and turn the switch off.', 'Store it upright.', 'If it will sit 3 weeks or more, drain the fuel and run the engine dry.'),
  ],
  hand_spreader: [
    lines('Safety', 'Never T-Storm in a hand spreader.', 'Check the label of any other product first.'),
    steps('Start', 'Measure the area.', 'Weigh the product for that area.', 'Fill the hopper with your finger off the trigger.'),
    steps('Spread', 'Turn the crank, then squeeze the trigger.', 'Spread half one way, then the rest across it.', 'Let go of the trigger before you stop cranking.'),
    lines('Clean', 'Empty it after each use.'),
  ],
  push_spreader: [
    steps('Start', 'Close the lever before you fill the hopper.', 'Keep the screen in the hopper.', 'Set the rate for this product.'),
    steps('Spread', 'Start walking, then open the lever.', 'Hold the handle so the spinner stays level.', 'Close the lever before you stop walking.'),
    steps('Clean', 'Empty it after each use.', 'Wash it, spinner too, and let it dry.', 'Grease the fittings and oil the moving parts.'),
  ],
};

module.exports = { EQUIPMENT_STEPS };
