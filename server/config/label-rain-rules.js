'use strict';

// Label rain rules for the visit-day spray check (owner 2026-10-26: plan page
// "Visit-Day Rain Rule", decisions D1 = A and D2 = A). Hand-read on 2026-10-26 from each product's
// EPA label (EPA PPLS) for the products used in the last 12 months; the label file and page ride with
// every rule so a reader can check the words.
//
//   duringRain     the label says "Do not make applications during rain" (or "during times of
//                  precipitation"). Judged on the start hour: a caution above the caution tier
//                  (reschedule-rules.js weather.rain). Never a hold: owner 2026-10-29, the card
//                  warns and the technician checks the site, so the dose always shows.
//   dryBeforeRain  the label ADVISES hours to dry before rain ("Avoid making applications when rainfall
//                  is expected before the product has sufficient time to dry (minimum 4 hours)"). A
//                  caution above 60% and the Warning level above 80%, like every rain rule; never a hold.
//   dryWarnOnly    the same dry time, read in the label audit of 2026-12-26 (owner: "these are only warnings for the
//                  tech"). The spray check and the storm alert read it as dryBeforeRain; auto-dispatch
//                  (dry-time.js) does not, so it never changes a visit's start time.
//   barkDry        the dry time a label asks for its bark (trunk) sprays only (TriStar, owner 2026-12-30). The job does not say
//                  how the product goes on, so the line names bark sprays and stays a caution. Auto-dispatch does not read it.
//   waterIn        rain or irrigation after the application helps (granules, root-zone products). No
//                  rain check.
//   heat           a label temperature line (owner 2026-10-29, plan page "Spray Weather Warnings",
//                  step 2): a caution when the start hour or the next one reads above `aboveF`,
//                  with the label's words (`text`) and what to do (`action`).
//   wind           a label wind line (owner 2026-10-30, "warn at each label's own number"): a caution
//                  when the start hour or the next one reads above `mph` (`orMore`: at `mph` too), from
//                  the spray-drift section of the use Waves makes of it. `services` limits it to the
//                  services that line is for (Cyper TC's line covers on-grade termite sprays only).
//                  A label with a line for each use lists them, the stricter first: the first line
//                  whose `services` match the visit (or that names none) applies.
//   cold           a label's cold line: a caution when the start hour or the next one reads below `belowF`.
//   wavesDry       the Waves rule for a weed killer sprayed on weeds that are up (owner 2026-10-09): 24 dry hours, whatever
//                  shorter time its label gives. A warning only (owner 2026-12-30): auto-dispatch does not read it.
//   wavesHeat      the Waves heat rule of a product (atrazine and Dismiss under 85°F): a caution at `underF` or above.
//   heavyRain      Florida's fertilizer line "Do not apply if heavy rain is expected" (owner 2026-10-30):
//                  the forecast gives no rain amount, so heavy rain is the start hour's forecast words
//                  ("heavy rain", "thunderstorms") with its rain chance on the same tiers: a caution
//                  above 60% and the Warning level above 80%.
// A tank spray whose label gives no dry time (not listed, or listed with no dry time) gets the Waves
// rule for its service (reschedule-rules.js serviceSensitivity) as its dry time; none when it is not a
// tank spray. olderLabel: EPA lists only a label filed before the registration moved to its current
// company, so the current wording may differ. `label` is the EPA PPLS file, or the company's current
// label URL (the catalog's label_url) with the date it was read.
//
// Keys are products_catalog.epa_reg_number exactly as stored; NAMED_RULES (below) hold the products
// that carry no EPA number.
const DRY_4H = 'Avoid making applications when rainfall is expected before the product has sufficient time to dry (minimum 4 hours).';

const WAVES_24H = Object.freeze({ hours: 24 });
const WAVES_85F = Object.freeze({ underF: 85 });

const LABEL_RAIN_RULES = Object.freeze({
  '53883-279': { product: 'Taurus SC', label: '053883-00279-20200617.pdf', duringRain: { page: 16, quote: 'Do not make treatments during times of precipitation.' } },
  '93182-23': { product: 'Navigator SC', label: '093182-00023-20240708.pdf', duringRain: { page: 19, quote: 'DO NOT make treatments during times of precipitation.' } },
  // The wind line is from the label filed 2026-11-05 (091234-00145-20261105.pdf).
  '91234-145': {
    product: 'Atticus Talak 7.9 F',
    label: '083520-00003-20130321.pdf',
    olderLabel: true,
    duringRain: { page: 3, quote: 'Do not make applications during rain.' },
    wind: { mph: 10, services: /\btermite\b/i, page: 8, quote: 'Do not make on-grade applications when sustained wind speeds are above 10 mph (at application site) at nozzle end height.', text: 'no on-grade spraying above 10 mph' },
  },
  // Read 2026-11-18 from the label PDF the catalog row's label_url names (SiteOne item D00001542; PDF pages). Owner 2026-11-18:
  // LESCO Crosscheck Plus is the house bifenthrin now; the Talak rule above stays for old records and leftover stock.
  '10404-120': {
    product: 'LESCO Crosscheck Plus',
    label: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/d00001542-label/d00001542-label.pdf',
    read: '2026-11-18',
    duringRain: { page: 7, quote: 'Do not make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 7, quote: DRY_4H },
    // Pre-construction termite work (page 32) has its own, stricter line; every other use reads page 5.
    wind: [
      { mph: 10, services: /\btermite\b/i, page: 32, quote: 'Do not make on-grade applications when sustained wind speeds are above 10 mph (at application site) at nozzle end height.', text: 'no on-grade spraying above 10 mph' },
      { mph: 15, page: 5, quote: 'Do not apply when wind speed exceeds 15 MPH.' },
    ],
  },
  '101563-6': { product: 'Delta Dust', label: '000432-00772-20141014.pdf', olderLabel: true, duringRain: { page: 5, quote: 'Do not make applications during rain.' } },
  '100-1066': {
    product: 'Demand CS',
    label: '000100-01066-20260128.pdf',
    duringRain: { page: 8, quote: 'DO NOT make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 8, quote: 'Avoid making applications when rainfall is expected before the product has sufficient time to dry (minimum of 4 hours).' },
    wind: { mph: 15, page: 8, quote: 'DO NOT apply when the wind speed is greater than 15 mph.' },
  },
  '53883-92': {
    product: 'Cyper TC',
    label: '053883-00092-20250915.pdf',
    duringRain: { page: 5, quote: 'Do not make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 5, quote: DRY_4H },
    wind: { mph: 10, services: /\btermite\b/i, page: 10, quote: 'Do not make on-grade applications when sustained wind speeds are above 10 mph (at application site) at nozzle end height.', text: 'no on-grade spraying above 10 mph' },
  },
  '53883-189': {
    product: 'Bifen XTS',
    label: '053883-00189-20141022.pdf',
    duringRain: { page: 3, quote: 'Do not make applications during rain.' },
    wind: { mph: 10, page: 12, quote: 'Do not apply when wind velocity exceeds 10 miles per hour.' },
  },
  '1021-2574': {
    product: 'Onslaught Fastcap',
    label: '001021-02574-20260305.pdf',
    duringRain: { page: 8, quote: 'Do not make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 8, quote: DRY_4H },
    wind: { mph: 15, page: 8, quote: 'Do not apply when the wind speed is greater than 15 mph.' },
  },
  '53883-335': {
    product: 'Tekko Pro IGR',
    label: '053883-00335-20250522.pdf',
    duringRain: { page: 5, quote: 'Do not make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 5, quote: DRY_4H },
    // Boom-less ground applications; handheld sprays are told to take precautions, with no number.
    wind: { mph: 15, page: 6, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' },
  },
  '53883-90': {
    product: 'Permethrin SFR',
    label: '053883-00090-20251212.pdf',
    duringRain: { page: 7, quote: 'DO NOT make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 7, quote: DRY_4H },
    wind: { mph: 15, page: 20, quote: 'Do not apply when the wind speed is greater than 15 mph.' },
  },
  '91234-31': {
    product: 'Empero Herbicide',
    label: '091234-00031-20261102.pdf',
    heat: {
      aboveF: 92,
      dayHigh: true,
      page: 11,
      quote: 'Do not apply tank mixtures if the crop is under heavy stress due to drought, water-saturated soils, poor fertility (especially low nitrogen levels), hail, frost, insects or when the maximum daytime temperature is above 92° F.',
      text: 'no tank mix above 92°F',
      action: 'Leave other products out of the tank (the surfactant is fine), or come back on a cooler day.',
    },
    dryBeforeRain: { hours: 4, page: 55, quote: 'This product is effective if no rainfall occurs within 3 hours, but best results are obtained with no rainfall or irrigation for at least 4 hours.' },
    wind: { mph: 15, page: 11, quote: 'Do not apply when wind speed exceeds 15 mph.' },
    wavesDry: WAVES_24H,
  },
  // Read from the current Envu label (the catalog's label_url) on 2026-10-30; the PPLS copy is a 2022 Bayer label
  // with no wind line.
  '101563-363': {
    product: 'Scion Insecticide',
    label: 'https://bynder.envu.com/asset/26d0a78e-4acd-469c-a189-cc799ef09929/Digital_PPM_Scion_UVX_Technology_Label_NA_US_EN.pdf',
    read: '2026-10-30',
    duringRain: { page: 3, quote: 'Do not make applications during rain.' },
    wind: { mph: 15, orMore: true, page: 15, quote: 'DO NOT make outdoor broadcast applications to turf and ornamentals when wind speed is 15 mph or greater.', text: 'no broadcast spraying at 15 mph or more' },
  },
  // Read from the current Envu label (the catalog's label_url) on 2026-10-29; the PPLS copy is a 2019 Bayer label.
  '101563-141': {
    product: 'Celsius WG',
    label: 'https://bynder.envu.com/m/65d25e1e68990f59/original/Digital_TO_Celsius-WG_label_NA_US_EN.pdf',
    read: '2026-10-29',
    heat: {
      aboveF: 90,
      page: 5,
      quote: 'DO NOT use a spray adjuvant at temperatures above 90 degrees.',
      text: 'no surfactant above 90°F',
      action: 'Leave the NIS out of the tank. Spot sprays on St. Augustine may slow its growth for a while (label).',
      also: { page: 4, quote: 'Spot treatments to St. Augustinegrass turf at temperatures above 90 degrees may cause temporary growth regulation.' },
    },
    wind: { mph: 10, page: 8, quote: 'DO NOT apply when wind speeds exceed 10 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '81880-24': { product: 'Sedgehammer Plus', label: '081880-00024-20200828.pdf', dryBeforeRain: { hours: 4, page: 6, quote: 'Avoid applications when rainfall is forecasted to occur within 4 hours.' }, wavesDry: WAVES_24H },
  '81880-1-10163': {
    product: 'Sedgehammer 75%',
    label: '081880-00001-20260901.pdf',
    dryBeforeRain: { hours: 4, page: 6, quote: 'Avoid applications when rainfall is forecasted to occur within 4 hours.' },
    wind: { mph: 10, page: 5, quote: 'DO NOT apply when wind speeds exceed 10 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '53883-283': {
    product: 'D-Fense Dust',
    label: '053883-00283-20260609.pdf',
    duringRain: { page: 8, quote: 'Do not make applications during rain.' },
    dryBeforeRain: { hours: 4, page: 8, quote: 'Avoid making applications when rainfall is expected before the product has sufficient time to dry (minimum 4 hours).' },
  },
  // The line sits in the label's aquatic section, so the words name water.
  '42750-255': {
    product: 'Fludioxonil SC Fungicide',
    label: '042750-00255-20251204.pdf',
    wind: { mph: 10, page: 6, quote: 'Do not apply when gusts or sustained winds exceed 10 mph', text: 'no spraying near water above 10 mph' },
  },
  '89442-34': {
    product: 'Halo 75WDG Select',
    label: '089442-00034-20191211.pdf',
    heat: {
      aboveF: 92,
      dayHigh: true,
      page: 34,
      quote: 'Do not apply tank mixtures if the turf is under severe stress due to drought, water-saturated soils, poor fertility (especially low nitrogen levels), hail, frost, insects or when the maximum daytime temperature is above 92°F.',
      text: 'no tank mix above 92°F',
      action: 'Leave other products out of the tank (the surfactant is fine), or come back on a cooler day.',
    },
    dryBeforeRain: { hours: 4, page: 25, quote: 'This product is effective if no rainfall occurs within 3 hours, but best results are obtained with no rainfall or irrigation for at least 4 hours.' },
    wind: { mph: 10, page: 6, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  // Read from the current Envu label (the catalog's label_url) on 2026-10-30; the PPLS copy is a 2010 FMC label
  // with no wind line.
  '101563-327': {
    product: 'Blindside Herbicide',
    label: 'https://bynder.envu.com/m/41196881a96d8876/original/Digital_FMC_Golf_Blindside_Label_NA_US_EN.pdf',
    read: '2026-10-30',
    dryBeforeRain: { hours: 24, page: 13, quote: 'Best weed control results will be obtained when no rainfall or irrigation occurs within 24 hours after application.' },
    wind: { mph: 10, page: 10, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' },
  },
  // Read from the current Envu label (the catalog's label_url) on 2026-10-30; the PPLS copy is a 1998 scan.
  '101563-60': {
    product: 'Merit 2F',
    label: 'https://bynder.envu.com/m/24cd8422578a7725/original/Digital_TO_Merit-2F_label_NA_US_EN.pdf',
    read: '2026-10-30',
    waterIn: { page: 8, quote: 'For optimum control, if rainfall does not occur within 24 hours after application, irrigate to move the active ingredient through the thatch.' },
  },
  // Pages of the EPA files read 2026-12-23. LESCO Bandit 2F is a listed name on the older Merit 2F registration.
  '432-1312': { product: 'LESCO Bandit 2F', label: '000432-01312-20161024.pdf', waterIn: { page: 8, quote: 'For optimum control, if rainfall does not occur within 24 hours after application, irrigate to move the active ingredient through the thatch.' } },
  '91234-58': { product: 'Defiance IGR', label: '091234-00058-20240809.pdf', wind: { mph: 15, page: 6, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' } },
  '89442-36': { product: 'Sulfentrazone 4SC Select', label: '089442-00036-20200707.pdf', wind: { mph: 10, page: 43, quote: 'To avoid drift, do not apply when wind speeds exceed 10 mph.' }, wavesDry: WAVES_24H, wavesHeat: WAVES_85F },
  '53883-379': { product: 'Quali-Pro Prodiamine 4L', label: '053883-00379-20220531.pdf', waterIn: { page: 6, quote: 'Weed control is most effective when Quali-Pro Prodiamine 4L is activated by at least 0.5 inches of rainfall or irrigation or shallow incorporation (1 to 2 inches for non-turf applications) before weed seeds germinate and within 14 days following application.' } },
  '100-1139-10404': { product: 'LESCO Stonewall 4FL (Barricade 4FL label)', label: '000100-01139-20240221.pdf', waterIn: { page: 14, quote: 'For optimum weed control, Barricade 4FL should be activated by at least 0.5 inch of rainfall or irrigation before weed seeds germinate and within 14 days following application.' } },
  '10404-122': { product: 'LESCO Stonewall 4L Herbicide', label: '010404-00122-20210617.pdf', waterIn: { page: 8, quote: 'For optimum weed control, this product should be activated by at least 0.5 inch of rainfall or irrigation before weed seeds germinate and within 14 days following application.' } },
  '53883-371': { product: 'Quali-Pro Abamectin 0.15 EC', label: '053883-00371-20251008.pdf', wind: { mph: 15, page: 5, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' } },
  '100-1323': { product: 'Heritage G', label: '000100-01323-20251117.pdf', waterIn: { page: 12, quote: 'Irrigate with at least 0.5 inches water within 24 hours after application if rainfall is not expected.' } },
  '100-1216': {
    product: 'Headway Fungicide',
    label: '000100-01216-20260403.pdf',
    waterIn: { page: 17, quote: 'Irrigate with 0.1 to 0.2 inches within 24 hours after application to facilitate movement into the root zone.' },
    wind: { mph: 15, page: 10, quote: 'Do not apply when wind speeds exceed 15 mph at the application site.' },
  },
  // No general water-in clause on Strobe Pro SC (only dormant-Bermuda Spring Dead Spot), so
  // job-card retains Waves' 4-hour lawn spray rain check alongside the 15 mph wind cap.
  '53883-418': {
    product: 'Quali-Pro Strobe Pro SC',
    label: '053883-00418-20260817.pdf',
    wind: { mph: 15, page: 7, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' },
  },
  '89442-41': {
    product: 'AzProp Select Fungicide',
    label: '089442-00041-20251110.pdf',
    waterIn: { page: 9, quote: 'Irrigate with 0.1 to 0.2 inches within 24 hours after application to facilitate movement into the root zone.' },
    wind: { mph: 10, page: 6, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.', text: 'no ground-boom spraying over 10 mph' },
  },
  '53883-480': {
    product: 'Suprado Insecticide',
    label: '053883-00480-20230908.pdf',
    duringRain: { page: 5, quote: 'DO NOT make applications during rain.' },
    waterIn: { page: 9, quote: 'Low volume applications (2 gallons per 1,000 ft2) must be watered in immediately with 0.25" - 0.5" of irrigation to move the active ingredient into the thatch and soil unless directed otherwise below for a specific pest.' },
    wind: { mph: 15, page: 5, quote: 'DO NOT apply when wind speeds exceed 15 mph at the application site.' },
  },
  // Turf sub-label (label pages 57 to 79); the crop sub-label's ground-boom line says 10 mph.
  '91234-74': { product: 'Artavia 2 SC', label: '091234-00074-20260701.pdf', wind: { mph: 15, page: 62, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' } },
  '100-1093': { product: 'Heritage WDG', label: '000100-01093-20250728.pdf', wind: { mph: 15, page: 11, quote: 'Do not apply when wind speeds exceed 15 mph at the application site.' } },
  '89442-35': { product: 'Azoxy 50WDG Select', label: '089442-00035-20201125.pdf', wind: { mph: 15, page: 6, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' } },
  '228-631-10404': { product: 'LESCO T-Storm 2G', label: '000228-00631-20230831.pdf', waterIn: { page: 6, quote: 'For best results, activate the application within 24 hours with irrigation or natural rainfall.' } },
  '10404-114': { product: 'LESCO Stonewall 0.37%', label: '010404-00114-20200501.pdf', waterIn: { page: 3, quote: 'Most effective weed control will be obtained when this product is activated by at least 0.5 inches of rainfall, irrigation, or shallow (1-2 inches) incorporation…' } },
  '10404-87': {
    product: 'LESCO Dimension 0.21% + fertilizer',
    label: '010404-00087-20250117.pdf',
    waterIn: { page: 4, quote: 'A best practice for improved weed control is when treated lawn or ornamental turfgrass is watered or receives rainfall within a few days after application of this product.' },
    heavyRain: { page: 8, quote: 'Do not apply if heavy rain is expected.' },
  },
  // Turf uses water in (p53, p68). The bark-spray rule ("Do not apply to wet bark, during rainfall or if
  // rain is expected within 4 hours", p64) covers tree trunk sprays only, which no job card plans.
  '59639-152': { product: 'Arena 50 WDG', label: '059639-00152-20210723.pdf', waterIn: { page: 68, quote: 'Follow application with sufficient irrigation or rainfall to move the active ingredient through the thatch.' } },
  // Label audit 2026-12-26: pages of the EPA files read that day.
  '59639-226': {
    product: 'Certainty',
    label: '059639-00226-20241107.pdf',
    wind: { mph: 10, page: 20, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '101563-315': {
    product: 'Dismiss NXT',
    label: '101563-00315-20260401.pdf',
    dryWarnOnly: { hours: 24, page: 7, quote: 'Best weed control results will be obtained when no rainfall or irrigation occurs within 24 hours after application.' },
    wind: { mph: 10, page: 9, quote: 'Applicators must only spray when wind speed is 10 miles per hour or less.' },
    wavesHeat: WAVES_85F,
  },
  '279-3295': {
    product: 'Dismiss',
    label: '000279-03295-20240718.pdf',
    wind: { mph: 10, page: 9, quote: 'Applicators may spray only when wind speed is between 3 and 10 mph.' },
    wavesDry: WAVES_24H, wavesHeat: WAVES_85F,
  },
  '7969-272': {
    product: 'Drive XLR8',
    label: '007969-00272-20191101.pdf',
    dryWarnOnly: { hours: 24, page: 7, quote: 'For best results, DO NOT water or irrigate for 24 hours after application.' },
    wind: { mph: 10, page: 4, quote: 'DO NOT apply when wind speeds are greater than 10 mph at the application site.' },
  },
  '100-1658': {
    product: 'Recognition',
    label: '000100-01658-20240216.pdf',
    wind: { mph: 10, page: 21, quote: 'DO NOT apply when wind speeds exceed 10 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '2217-1031': {
    product: 'SpeedZone Southern',
    label: '002217-01031-20240809.pdf',
    wind: { mph: 10, page: 8, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '10404-43': {
    product: 'LESCO Three-Way',
    label: '010404-00043-20211102.pdf',
    dryWarnOnly: { hours: 4, page: 7, quote: 'do not apply if rain is expected within 4 hours after the application' },
    heat: { aboveF: 90, page: 7, quote: 'Avoid broadcast applications when air temperature exceeds 90°F.', text: 'no broadcast spraying above 90°F', action: 'Spot spray only, or come back in a cooler hour.' },
    wind: { mph: 15, page: 6, quote: 'Do not apply when wind species exceed 15 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '100-1084': {
    product: 'Fusilade II',
    label: '000100-01084-20260715.pdf',
    wind: { mph: 15, page: 14, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' },
    wavesDry: WAVES_24H,
  },
  '91234-309': {
    product: 'Vendra II',
    label: '091234-00309-20250324.pdf',
    wind: { mph: 15, page: 9, quote: 'Do not apply when wind speeds exceed 15 mph at the application site.' },
    wavesDry: WAVES_24H,
  },
  '91234-75': {
    product: 'Torocity',
    label: '091234-00075-20260929.pdf',
    wind: { mph: 15, page: 6, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' },
  },
  '62719-542': {
    product: 'Dimension 2EW',
    label: '062719-00542-20210702.pdf',
    wind: { mph: 15, page: 51, quote: 'Do not apply when wind speeds exceed 15 miles per hour at the application site.' },
  },
  '7969-210': {
    product: 'Termidor SC',
    label: '007969-00210-20240430.pdf',
    duringRain: { page: 7, quote: 'DO NOT make treatments while precipitation is occurring.' },
  },
  '499-563': {
    product: 'Termidor Foam',
    label: '000499-00563-20160411.pdf',
    duringRain: { page: 5, quote: 'DO NOT apply in any area during precipitation' },
  },
  '53883-118': {
    product: 'Bifen I/T',
    label: '053883-00118-20260901.pdf',
    duringRain: { page: 7, quote: 'Do not make applications during rain.' },
    dryWarnOnly: { hours: 4, page: 7, quote: DRY_4H },
    wind: [
      { mph: 10, services: /\bmosquito/i, page: 27, quote: 'Do not apply when wind speed exceeds 10 MPH.' },
      { mph: 15, page: 7, quote: 'Do not apply when the wind speed is greater than 15 mph.' },
    ],
  },
  '279-3206': {
    product: 'Talstar P',
    label: '000279-03206-20240805.pdf',
    duringRain: { page: 3, quote: 'Do not make applications during rain.' },
    wind: [
      { mph: 10, services: /\btermite\b/i, page: 10, quote: 'Do not make on-grade applications when sustained wind speeds are above 10 mph (at application site) at nozzle end height.', text: 'no on-grade spraying above 10 mph' },
      { mph: 10, services: /\bmosquito/i, page: 7, quote: 'Do not apply when wind speed exceeds 10 mph' },
    ],
  },
  '53883-310': { product: 'Quali-Pro Chlorothalonil 720 SFT', label: '053883-00310-20240306.pdf', wind: { mph: 10, page: 8, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' } },
  '53883-389': {
    product: 'Cyzmic CS',
    label: '053883-00389-20260731.pdf',
    duringRain: { page: 13, quote: 'Do not make applications during rain.' },
    dryWarnOnly: { hours: 4, page: 13, quote: DRY_4H },
    wind: { mph: 15, orMore: true, page: 13, quote: 'DO NOT make outdoor broadcast applications to ornamentals when wind speed is 15 mph or greater.', text: 'no broadcast spraying on shrubs at 15 mph or more' },
  },
  '101563-143': {
    product: 'Suspend Polyzone',
    label: '101563-00143-20261022.pdf',
    duringRain: { page: 10, quote: 'Do not make applications during rain.' },
    dryWarnOnly: { hours: 4, page: 10, quote: DRY_4H },
    wind: { mph: 15, page: 10, quote: 'Do not apply when the wind speed is greater than 15 mph' },
  },
  '91234-243': {
    product: 'Adjourn SC',
    label: '091234-00243-20260929.pdf',
    duringRain: { page: 5, quote: 'Do not make applications during rain.' },
    dryWarnOnly: { hours: 4, page: 5, quote: DRY_4H },
    wind: { mph: 15, page: 5, quote: 'DO NOT apply when the wind speed is greater than 15 mph.' },
  },
  '101563-196': {
    product: 'Tetrino',
    label: '101563-00196-20240827.pdf',
    wind: { mph: 10, page: 6, quote: 'Applications are prohibited when the wind speed exceeds 10 miles per hour.' },
  },
  '100-1680': {
    product: 'Acelepryn Xtra',
    label: '000100-01680-20230626.pdf',
    wind: { mph: 15, orMore: true, page: 10, quote: 'AVOID APPLICATIONS DURING GUSTY WIND CONDITIONS (i.e., 15 mph or greater).', text: 'avoid spraying at 15 mph or more' },
  },
  '86203-11-59639': {
    product: 'Safari 20 SG',
    label: '086203-00011-20170810.pdf',
    wind: { mph: 10, page: 13, quote: 'Do not apply when wind velocity exceeds 10 mph.' },
  },
  '53883-514': {
    product: 'Quali-Pro Imidacloprid 2F',
    label: '066222-00203-20131203.pdf',
    wind: { mph: 15, page: 27, quote: 'Do not apply when winds are greater than 15 mph and avoid gusty and windless conditions.' },
  },
  '5481-643-101563': {
    product: 'Dylox 420 SL',
    label: '000432-01464-20140918.pdf',
    wind: { mph: 10, page: 4, quote: 'For ground boom applications, apply with nozzle height no more than 4 feet above the ground or crop canopy and when wind speed is 10 mph or less at the application site', text: 'no boom spraying above 10 mph' },
  },
  '5481-641-101563': {
    product: 'Dylox 6.2 G',
    label: '000432-01308-20150120.pdf',
    duringRain: { page: 4, quote: 'Do not make applications during rain.' },
  },
  '101563-130': {
    product: 'Kontos',
    label: '101563-00130-20251113.pdf',
    wind: { mph: 15, page: 4, quote: 'Do not apply when winds are greater than 15 mph and avoid gusty and windless conditions.' },
  },
  '70506-537': {
    product: 'Floramite SC',
    label: '070506-00537-20240911.pdf',
    wind: { mph: 10, page: 5, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' },
  },
  '42750-320': {
    product: 'Bifenamite 2SC',
    label: '042750-00320-20191129.pdf',
    wind: { mph: 10, page: 6, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' },
  },
  '70051-9-59807': {
    product: 'Azatin O',
    label: '070051-00009-20220926.pdf',
    dryWarnOnly: { hours: 24, page: 8, quote: 'Do not apply if rain is forecast within the next 24 hours.' },
  },
  '101563-388': {
    product: 'Talstar XTRA granules',
    label: '101563-00388-20260612.pdf',
    duringRain: { page: 3, quote: 'Do not make applications during rain.' },
    wind: { mph: 15, page: 3, quote: 'Do not apply when the wind speed is greater than 15 mph.' },
  },
  '228-610-9198': {
    product: 'Andersons Grubout Plus',
    label: '000228-00610-20260219.pdf',
    duringRain: { page: 5, quote: 'Do not make applications during rain.' },
    heavyRain: { page: 6, quote: 'Do not apply if heavy rain is expected.' },
    wind: { mph: 15, page: 5, quote: 'Do not apply when the wind speed is greater than 15 mph.' },
  },
  '432-1217': {
    product: 'Topchoice',
    label: '000432-01217-20180320.pdf',
    wind: { mph: 10, page: 4, quote: 'Apply this pesticide when the potential for drift to nearby bodies of water is minimal (wind speed is 10 mph or less and the wind is blowing away from the body of water).', text: 'not near water above 10 mph' },
  },
  '101563-142': {
    product: 'Armada 50 WDG',
    label: '101563-00142-20250724.pdf',
    duringRain: { page: 8, quote: 'Do not apply during rain.' },
    wind: { mph: 10, page: 9, quote: 'must register between 3 and 10 miles per hour.', text: 'no boom spraying above 10 mph' },
  },
  '91234-262': {
    product: 'Atticus Gunner',
    label: '091234-00262-20220705.pdf',
    wind: { mph: 10, page: 6, quote: 'DO NOT apply when wind speeds exceed 10 miles per hour at the application site.' },
  },
  '1001-87': {
    product: 'Torque SC',
    label: '001001-00087-20131115.pdf',
    wind: { mph: 15, page: 7, quote: 'Do not apply when wind velocity exceeds 15 mph.' },
  },
  '100-1481': {
    product: 'Advion Fire Ant Bait',
    label: '000100-01481-20200417.pdf',
    dryWarnOnly: { hours: 3, page: 9, quote: 'Rainfall or irrigation within 2 to 3 hours after application may reduce effectiveness and a repeat application within 7 days may be necessary to achieve the desired level of control.' },
  },
  '100-1483': {
    product: 'Advion Insect Granule',
    label: '000100-01483-20191219.pdf',
    duringRain: { page: 6, quote: 'allow grass that is wet with dew, rainfall or irrigation to dry before application.', text: 'put it on dry grass' },
  },
  // Label audit 2026-12-30: the EPA files of the products that had no rule. A ground-boom wind line is read for our sprayers too.
  '19713-11': {
    product: 'Atrazine 4L',
    label: '019713-00011-20260211.pdf',
    dryWarnOnly: { hours: 48, page: 18, quote: 'Rain or watering within 2 to 3 days of application may decrease the effectiveness on emerged weeds.' },
    wind: { mph: 10, page: 6, quote: 'Do not apply when wind speeds exceed 10 mph at the application site.' },
    wavesHeat: WAVES_85F,
  },
  '53883-430': {
    product: 'QP MSM 60DF',
    label: '053883-00430-20210108.pdf',
    dryWarnOnly: { hours: 48, page: 4, quote: 'Runoff of this product will be greatly reduced by avoiding applications when rainfall or irrigation is expected to occur within 48 hours.' },
    wind: { mph: 10, page: 6, quote: 'DO NOT apply when wind speeds exceed 10 miles per hour at the application site.' },
  },
  '91234-120': { product: 'Atticus Sertay', label: '091234-00120-20251017.pdf', wind: { mph: 10, page: 10, quote: 'Do not apply when wind speeds exceed 10 miles per hour at the application site.' }, wavesDry: WAVES_24H },
  '2217-996': {
    product: 'Avenue South',
    label: '002217-00996-20231025.pdf',
    cold: { belowF: 50, page: 12, quote: 'Do not broadcast apply this product to St. Augustinegrass when ambient temperatures are below 50°F.', text: 'no broadcast spraying on St. Augustine below 50°F' },
    wind: { mph: 10, page: 9, quote: 'Applicators may spray only when wind speed is between 3 and 10 mph.' },
    wavesDry: WAVES_24H,
  },
  '101563-365': { product: 'Xonerate 2SC', label: '000279-03621-20220106.pdf', wind: { mph: 15, page: 7, quote: 'Do not apply when wind speeds exceed 15 mph at the application site.' }, wavesDry: WAVES_24H },
  '101563-207': {
    product: 'Specticle FLO',
    label: '000432-01608-20200831.pdf',
    wind: { mph: 10, page: 4, quote: 'Do not spray near sensitive plants if wind is gusty, below 2 mph, or in excess of 10 mph and moving in the direction of adjacent areas of sensitive crops or plants.', text: 'no spraying toward plants above 10 mph' },
  },
  '2217-937': { product: 'Zylam', label: '002217-00937-20191223.pdf', wind: { mph: 10, page: 9, quote: 'Do not apply when wind velocity exceeds 10 mph.' } },
  '53883-343': { product: 'Strobe 50WG', label: '053883-00343-20140624.pdf', wind: { mph: 15, page: 8, quote: 'Do not apply when winds are greater than 10-15 mph to avoid drift or wind skips.' } },
  '53883-363': { product: 'Quali-Pro PPZ 14.3', label: '053883-00363-20230822.pdf', wind: { mph: 15, page: 6, quote: 'DO NOT apply at wind speeds greater than 15 mph.' } },
  '100-1543': { product: 'Mainspring GNL', label: '000100-01543-20230927.pdf', wind: { mph: 15, page: 10, quote: 'DO NOT apply when wind speeds exceed 15 mph at the application site.' } },
  '100-1534': {
    product: 'Velista',
    label: '000100-01534-20240418.pdf',
    dryWarnOnly: { hours: 48, page: 5, quote: 'Runoff of this product will be reduced by avoiding applications when rainfall is forecasted to occur within 48 hours.' },
  },
  // Its 10 mph line is for aircraft only, so it is not a wind line here.
  '8033-106': {
    product: 'TriStar 8.5 SL',
    label: '008033-00106-20241210.pdf',
    barkDry: { hours: 12, page: 13, quote: 'Do not apply to wet bark, or during rainfall, or if rain is expected within 12 hours after application.' },
  },
  '2724-496': {
    product: 'Extinguish Plus',
    label: '002724-00496-20240313.pdf',
    dryWarnOnly: { hours: 24, page: 6, quote: 'Avoid making applications if it is likely to rain within 24 hours of application' },
  },
});

// Fertilizers carry no EPA registration (the catalog stores 'N/A'), so these rules match the catalog name. Read from
// the company label (the catalog's label_url) on 2026-10-30.
const NAMED_RULES = Object.freeze([
  {
    name: /\bgreen flo phyte plus\b/i,
    rule: {
      product: 'LESCO Green Flo Phyte Plus',
      label: 'https://www.siteone.com/pdf/sdsPDF?resourceId=24797',
      read: '2026-10-30',
      heavyRain: { page: 1, quote: 'DO NOT APPLY IF HEAVY RAIN IS EXPECTED.' },
      heat: {
        aboveF: 90,
        page: 2,
        quote: 'Do not apply LESCO Green Flo Phyte Plus to foliage of any plant when temperatures are above 90˚ F.',
        text: 'no spraying on leaves above 90°F',
        action: 'Spray it in a cooler hour, or on another day.',
      },
    },
  },
  {
    name: /\bhigh manganese combo\b/i,
    rule: {
      product: 'LESCO High Manganese Combo',
      label: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/rb-ue-labels-24471_486352_label_084053ca-label-246405/rb-ue-labels-24471-486352-label-084053ca-label-246405.pdf',
      read: '2026-10-30',
      heavyRain: { page: 1, quote: 'DO NOT APPLY IF HEAVY RAIN IS EXPECTED.' },
    },
  },
]);

// The other EPA number of a registration that moved to a new company (EPA PPLS transfer history): the same product, so it
// reads the rule above. A catalog row or a jug can carry either one.
const SAME_REGISTRATION = Object.freeze({
  '432-1507': '101563-141', // Celsius WG
  '279-3411': '101563-327', // Blindside
  '101563-284': '279-3295', // Dismiss
  '279-3383': '101563-315', // Dismiss NXT
  '432-1513': '101563-142', // Armada
  '432-1514': '101563-143', // Suspend PolyZone
  '432-1591': '101563-196', // Tetrino
  '279-3612': '101563-363', // Scion
  '8033-106-1001': '8033-106', // TriStar 8.5 SL, the number on the Cleary jug and in the catalog
  '101563-36': '432-1217', // Topchoice: Envu's 101563-36 label prints the same wind sentence
});

// A registered product by its EPA number only; a name match is for a product with no registration.
function labelRainRuleFor(product) {
  const key = String(product?.epa_reg_number || '').trim();
  if (/^\d/.test(key)) return LABEL_RAIN_RULES[SAME_REGISTRATION[key] || key] || null;
  const name = String(product?.name || '');
  return NAMED_RULES.find((entry) => entry.name.test(name))?.rule || null;
}

module.exports = { LABEL_RAIN_RULES, NAMED_RULES, labelRainRuleFor };
