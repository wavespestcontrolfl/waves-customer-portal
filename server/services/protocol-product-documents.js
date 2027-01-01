// Document references only. Neither a trade name nor a transferred registration
// authorizes a rate, a substitution on a job, or an inventory selection.
const guide = require('../config/tree-shrub-field-guide.json').products;
const historical = 'https://www3.epa.gov/pesticides/chem_search/ppls/000432-01217-20180320.pdf';
const topchoice = 'Topchoice Granular Insecticide';
const references = [
  { id: 'document-499-550', product: 'PT Wasp-Freeze II', epa: '499-550', sections: [{ title: 'Applications', page: 5 }],
    labelUrl: 'https://www3.epa.gov/pesticides/chem_search/ppls/000499-00550-20260226.pdf',
    sdsUrl: 'https://download.basf.com/p1/000000000030599963_SDS_CPA_US/en_US/PT_Wasp-Freeze_II_Wasp_%2526_Hornet_Insect._30599963_SDS_CPA_US_en_5-0.pdf' },
  { id: 'document-73079-12', product: 'CimeXa Insecticide Dust', epa: '73079-12',
    labelUrl: 'https://rockwelllabs.com/wp-content/uploads/2021/04/CimeXa-Product-Label.pdf',
    sdsUrl: 'https://rockwelllabs.com/wp-content/uploads/2025/05/CimeXa-Insecticide-Dust-SDS-Version-1.2.pdf' },
  { id: 'document-432-1217', product: topchoice, epa: '432-1217', archived: true, labelUrl: historical, sdsUrl: null,
    documentNote: 'Archived registration. Check the container. Current registration is 101563-36.' },
];

const treeNames = [
  { short: 'DiPel PRO DF', name: 'DiPel PRO DF Biological Insecticide', epa: '73049-39', form: 'DF' },
  { short: 'Zylam Liquid', name: 'Zylam Insecticide', epa: '2217-937', form: 'SL' },
  { short: 'LESCO 13-0-13', name: 'LESCO 13-0-13 60% PolyPlus Landscape', form: 'granular', key: 'f13013' },
  { short: 'LESCO 8-0-12 #511542', name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', form: 'granular', key: 'f8012' },
  { short: 'Sequestar 6% Fe EDDHA', name: 'Sequestar 6% Fe EDDHA Soluble Micronutrient', form: 'dry soluble', key: 'sequestar' },
];

// Physical PDF pages, including cover letters. These shortcuts only navigate
// the named edition. Reviewed directions use the separate EPA evidence path.
const labelPages = [
  ['Atticus Antapex WSG', '91234-401', 'WSG',
    'https://www3.epa.gov/pesticides/chem_search/ppls/091234-00401-20251216.pdf', [['Indoor uses', 7], ['Outdoor uses', 10]]],
  ['Taurus SC', '53883-279', 'SC',
    'https://www.controlsolutionsinc.com/hubfs/Specimen%20Labels/Specimen-Taurus%20SC-53883-279.pdf', [['Perimeter', 13]]],
  ['Navigator SC', '93182-23', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/093182-00023-20240708.pdf', [['Pre-construction', 9], ['Post-construction', 10], ['Perimeter', 19]]],
  ['Tekko Pro IGR', '53883-335', 'emulsifiable concentrate',
    'https://www3.epa.gov/pesticides/chem_search/ppls/053883-00335-20250522.pdf', [['Cockroaches', 8], ['Flying insects', 11]]],
  ['Artavia 2 SC (Azoxy)', '91234-74', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/091234-00074-20260701.pdf', [['Turf diseases', 65]]],
  ['Certainty Turf Herbicide', '59639-226', 'WDG',
    'https://www3.epa.gov/pesticides/chem_search/ppls/059639-00226-20241107.pdf', [['Warm-season turf', 22]]],
  ['Velista', '100-1534', 'WDG',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01534-20240418.pdf', [['Turf diseases', 12]]],
  ['Termidor SC', '7969-210', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/007969-00210-20240430.pdf', [['Pre-construction', 8], ['Post-construction', 10]]],
  ['DiPel PRO DF Biological Insecticide', '73049-39', 'DF',
    'https://www3.epa.gov/pesticides/chem_search/ppls/073049-00039-20260901.pdf', [['Ornamentals', 18]]],
  ['Suspend Polyzone', '101563-143', 'SC',
    'https://bynder.envu.com/m/5044cd9c36d9212a/original/Digital_PPM_Suspend-PolyZone_label_NA_US_EN.pdf', [['Mosquitoes', 9]]],
  ['Adjourn SC', '91234-243', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/091234-00243-20260929.pdf', [['Mosquitoes', 11]]],
  ['Termidor Foam', '499-563', 'foam',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000499-00563-20160411.pdf', [['Applications', 5]]],
  ['Zylam Insecticide', '2217-937', 'SL',
    'https://www3.epa.gov/pesticides/chem_search/ppls/002217-00937-20191223.pdf', [['Trees and shrubs', 10], ['Foliar guide', 15]]],
  ['Arborjet Arbor OTC Fungicide 5 oz', '74578-7', 'soluble powder',
    'https://www3.epa.gov/pesticides/chem_search/ppls/074578-00007-20140129.pdf', [['Palms', 6]]],
  ['Arborjet PHOSPHO-Jet Systemic Fungicide', '74578-3', 'liquid (tree injection)',
    'https://www3.epa.gov/pesticides/chem_search/ppls/074578-00003-20190530.pdf', [['Palms', 23]]],
  ['Acelepryn Insecticide', '100-1489', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01489-20240111.pdf', [['Lawn grubs', 21]]],
  ['Celsius WG', '101563-141', 'WG',
    'https://bynder.envu.com/m/65d25e1e68990f59/original/Digital_TO_Celsius-WG_label_NA_US_EN.pdf', [['Grass types and limits', 4], ['Rates', 5], ['Weeds controlled', 6]]],
  ['SpeedZone Southern', '2217-1031', 'EW',
    'https://www3.epa.gov/pesticides/chem_search/ppls/002217-01031-20240809.pdf', [['Where to use', 10], ['Rates', 11], ['Timing and weeds', 12]]],
  ['Dismiss NXT', '101563-315', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/101563-00315-20260401.pdf', [['Grass types and rates', 14], ['Sedges', 16]]],
  ['Prodiamine 65 WDG', '53883-429', 'WDG',
    'https://www3.epa.gov/pesticides/chem_search/ppls/053883-00429-20251124.pdf', [['Lawn rates', 10], ['Beds', 12]]],
  ['Primo Maxx Plant Growth Regulator for Turf', '100-937', 'ME',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000100-00937-20151208.pdf', [['Bahia and common Bermuda', 14], ['St. Augustine and Zoysia', 15]]],
  ['Acelepryn Xtra', '100-1680', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01680-20230626.pdf', [['Caterpillars and grubs', 18], ['Chinch bugs', 20]]],
  ['Advion Evolution Cockroach Gel Bait', '100-1484', 'gel bait',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01484-20240725.pdf', [['Rates and indoor use', 6], ['Food areas', 7]]],
  ['Snapshot 2.5TG', '62719-175', 'granular (2.5TG)',
    'https://www3.epa.gov/pesticides/chem_search/ppls/062719-00175-20230811.pdf', [['Rates', 13], ['Weeds controlled', 14]]],
  ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', '81880-1-10163', 'WDG',
    'https://www.gowanco.com/sites/default/files/2022-09/Sedgehammer%2081880-1-10163%20%2802-R0621EPA%29.pdf', [['Weeds and lawn rates', 4], ['Grass types and beds', 5]]],
  ['Bora-Care', '64405-1', 'liquid',
    'https://nisuscorp.com/wp-content/uploads/download-manager-files/Bora-Care_Label.pdf', [['Mixing', 5], ['Existing buildings', 8], ['Termite pretreatment', 9]]],
  ['MGK Crossfire Bed Bug Concentrate', '1021-2776', 'liquid concentrate',
    'https://mgk.com/product_docs/15603/ldEAI003.pdf', [['Where to spray', 1], ['Mixing', 2]]],
  ['Delta Dust', '101563-6', 'dust',
    'https://bynder.envu.com/m/55b85cee38c94e8f/original/Digital_PPM_DeltaDust-Insecticide_Label_NA_US_EN.pdf',
    [['Where to use and rate', 3], ['Indoor use', 4], ['Termites and wasps', 5], ['Outdoor use', 7]]],
  ['TriStar 8.5 SL Insecticide', '8033-106-1001', 'SL',
    'https://www.cdms.net/ldat/ldUCA001.pdf', [['Rates by pest', 10], ['Yearly limits', 12], ['Small tank mixing', 21]]],
  ['Distance IGR', '59639-96', 'EC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/059639-00096-20231108.pdf', [['Foliar spray rates', 14], ['Drench rates', 16]]],
  ['LESCO Crosscheck Plus', '10404-120', 'flowable',
    'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/d00001542-label/d00001542-label.pdf',
    [['Dilution chart', 11], ['Outside and perimeter', 18], ['Mosquitoes', 19], ['Indoor use', 20], ['Lawn rates', 40]]],
  // EPA moved registration 279-3295 (printed in this file) to 101563-284 in March 2025.
  ['Dismiss 64 oz', '101563-284', 'SC',
    'https://www3.epa.gov/pesticides/chem_search/ppls/000279-03295-20240718.pdf', [['Lawn limits', 12], ['Grass types and rates', 13], ['Sedges', 16]]],
];

function labelSections(p) {
  const edition = labelPages.find(([name, epa, form, url]) => p.name === name && p.epa_reg_number === epa
    && p.formulation === form && p.label_url === url);
  return edition?.[4].map(([title, page]) => ({ title, page }));
}

function treeDocument(alias, catalog) {
  const matches = catalog.filter(p => p.name === alias.name);
  if (matches.length !== 1) return null;
  const p = matches[0];
  if (p.formulation !== alias.form || p.epa_reg_number !== (alias.epa || 'N/A')) return null;
  if (alias.key && (!p.label_url || p.label_url !== guide[alias.key]?.url)) return null;
  return p;
}

function searchAliases(catalog) {
  const aliases = new Map();
  for (const alias of treeNames) {
    const match = treeDocument(alias, catalog);
    if (match) aliases.set(match.id, alias.short);
  }
  return aliases;
}

function archivedReference(p) {
  return references.find(r => r.archived && r.product === p.name && r.epa === p.epa_reg_number);
}

function referenceList(products) {
  return references.filter(ref => !products.some(p => p.product === ref.product && p.epa === ref.epa))
    .map(ref => ({ ...ref, documentOnly: true }));
}

function referenceFor(row, catalog, isTree) {
  const source = references.find(r => r.product === row.product && r.epa === row.epa);
  if (source) return source;
  if (!isTree) return null;
  const alias = treeNames.find(a => a.short === row.product && (a.epa || null) === (row.epa || null));
  const p = alias && treeDocument(alias, catalog);
  return p && { id: p.id, sections: labelSections(p), labelUrl: p.label_url, sdsUrl: p.sds_url, formulation: p.formulation };
}

function catalogLabel(p) {
  if (p?.name === topchoice && p.epa_reg_number === '101563-36' && p.formulation === 'granular' && p.label_url === historical) {
    return 'https://bynder.envu.com/m/3ffbf0b3b1f69998/original/Digital_TO_Topchoice_Label_NA_US_EN.pdf';
  }
  return p?.label_url;
}

const safeLink = url => typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url) ? url : null;
const documentLink = url => typeof url === 'string' && /^\/labels\/[a-z0-9_-]+\.pdf$/i.test(url)
  ? 'https://portal.wavespestcontrol.com' + url : safeLink(url);

// The columns heldDocuments reads a catalog row by.
const heldColumns = ['name', 'epa_reg_number', 'formulation', 'label_url', 'sds_url'];

/** The addresses the portal holds for one document (`type`: label | sds) of a catalog row, or of a reference by its id. First the one
 *  the SOPs show. */
function heldDocuments(id, type, row) {
  const reference = references.find(r => r.id === id);
  if (reference) return [type === 'label' ? reference.labelUrl : reference.sdsUrl].filter(Boolean);
  return (type === 'label' ? [catalogLabel(row), row?.label_url] : [row?.sds_url]).filter(Boolean);
}

module.exports = { heldDocuments, heldColumns, safeLink, documentLink, archivedReference, labelSections, searchAliases, referenceList, referenceFor, catalogLabel };
