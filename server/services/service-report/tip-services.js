// The service keys the tips name (tip-library.js, interesting-tips.js).
// Every general-pest identity (recurring, one-time, WaveGuard) and the
// native-roach packages: the service keys several tips share.
const GENERAL_PEST_SERVICES = Object.freeze(["pest_initial_palmetto_knockdown", "pest_control", "pest_recurring", "pest_general_quarterly", "pest_general_bimonthly", "pest_general_monthly", "pest_general_semiannual", "waveguard_membership", "pest_onetime", "one_time_pest_control", "pest_initial_cleanout"]);
const NATIVE_ROACH_SERVICES = Object.freeze(['cockroach_control', 'pest_initial_roach', 'pest_initial_palmetto_knockdown']);

// The misting system's visits: put in, refilled, serviced.
const MISTING_SERVICES = Object.freeze(['mosquito_misting_system', 'mosquito_misting_install', 'mosquito_misting_refill', 'mosquito_misting_service']);
// Every mosquito identity, and the termite services that place bait.
const MOSQUITO_SERVICES = Object.freeze(['mosquito_monthly', 'mosquito_recurring', 'mosquito_seasonal', 'mosquito', 'mosquito_one_time', 'mosquito_onetime', 'mosquito_event', ...MISTING_SERVICES]);
const TERMITE_BAIT_SERVICES = Object.freeze(['termite_bait', 'termite_active_bait_quarterly', 'termite_cartridge_replacement', 'pest_termite_bait_quarterly', 'termite_installation_setup', 'termite_active_annual']);

module.exports = { GENERAL_PEST_SERVICES, NATIVE_ROACH_SERVICES, MOSQUITO_SERVICES, MISTING_SERVICES, TERMITE_BAIT_SERVICES };
