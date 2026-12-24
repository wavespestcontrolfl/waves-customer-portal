import { describe, expect, it } from 'vitest';
import { applyHistoryToWdoFindings, applyProfileToWdoFindings, withPreviousTreatment } from './wdoProfileToFindings';
import {
  isWdoFieldVisible,
  wdoSectionTwoContradictionClient,
  wdoSectionTwoIssueClient,
} from './wdoReportFields';

describe('wdoProfileToFindings — slab-on-grade compliance', () => {
  it('never writes Crawlspace into inaccessible_areas for slab-on-grade homes', () => {
    const out = applyProfileToWdoFindings({}, {
      foundationType: 'Slab-on-grade',
      constructionMaterial: 'CBS / Concrete Block',
      yearBuilt: 2014,
      roofType: 'Shingle',
    });
    expect(out.inaccessible_areas).toBeUndefined();
    expect(out.structure_type).toBe('CMU / Concrete Masonry Unit');
    expect(out.comments).toContain('Foundation: Slab-on-grade.');
  });

  it('still reminds the tech when a crawlspace foundation is reported', () => {
    const out = applyProfileToWdoFindings({}, {
      foundationType: 'Crawlspace / Pier and Beam',
    });
    expect(out.inaccessible_areas).toContain('Crawlspace present');
  });
});

describe('wdoReportFields — Section 4 visibility & Section 2 validation', () => {
  it('hides Section 4 treatment subfields until treated_at_inspection is Yes, and gates spot location on Spot treatment', () => {
    const untreated = { treated_at_inspection: 'No', treatment_method: 'Spot treatment' };
    for (const key of ['organism_treated', 'pesticide_used', 'treatment_terms', 'treatment_method', 'spot_treatment_location', 'treatment_notice_location']) {
      expect(isWdoFieldVisible('wdo_inspection', key, untreated)).toBe(false);
    }
    expect(isWdoFieldVisible('wdo_inspection', 'notice_location', untreated)).toBe(true);

    const wholeTreated = { treated_at_inspection: 'Yes', treatment_method: 'Whole structure' };
    expect(isWdoFieldVisible('wdo_inspection', 'pesticide_used', wholeTreated)).toBe(true);
    expect(isWdoFieldVisible('wdo_inspection', 'spot_treatment_location', wholeTreated)).toBe(false);

    const spotTreated = { treated_at_inspection: 'Yes', treatment_method: 'Spot treatment' };
    expect(isWdoFieldVisible('wdo_inspection', 'spot_treatment_location', spotTreated)).toBe(true);
  });

  it('flags Section 2 contradictions and incomplete findings accurately', () => {
    expect(wdoSectionTwoContradictionClient({
      wdo_finding: 'No visible signs of WDO observed',
      live_wdo: 'Live termites at garage sill',
    })).toMatch(/Section 2 contradiction/i);
    expect(wdoSectionTwoContradictionClient({ wdo_finding: '' })).toBeNull();
    expect(wdoSectionTwoIssueClient({ wdo_finding: '' })).toMatch(/Select an FDACS Section 2 finding/i);
    expect(wdoSectionTwoIssueClient({ wdo_finding: 'Visible evidence of WDO observed' })).toMatch(/Live WDO, Evidence, or Damage/i);
    expect(wdoSectionTwoIssueClient({
      wdo_finding: 'Visible evidence of WDO observed',
      wdo_damage: 'Surface galleries on east door trim',
    })).toBeNull();
  });
});

describe('previous treatment and Section 2 rules', () => {
  const No = { previous_treatment_evidence: 'No' };
  const Yes = { previous_treatment_evidence: 'Yes' };
  it('a treatment that was found turns No to Yes, and nothing turns Yes back', () => {
    expect(withPreviousTreatment(No, 'Yes')).toEqual(Yes);
    expect(withPreviousTreatment(Yes, 'No')).toEqual(Yes);
    expect(withPreviousTreatment({}, 'No')).toEqual(No);
    expect(withPreviousTreatment(No, '')).toEqual(No);
    expect(applyHistoryToWdoFindings(No, { previousTreatment: 'yes', treatmentNotes: 'Tented 2019' }))
      .toEqual({ ...Yes, previous_treatment_notes: 'Tented 2019' });
    expect(applyHistoryToWdoFindings(Yes, { previousTreatment: 'unknown' })).toEqual(Yes);
  });

  it('asks what was seen only after visible evidence, and never hides words already there', () => {
    const none = { wdo_finding: 'No visible signs of WDO observed' };
    for (const key of ['live_wdo', 'wdo_evidence', 'wdo_damage']) {
      expect(isWdoFieldVisible('wdo_inspection', key, {})).toBe(false);
      expect(isWdoFieldVisible('wdo_inspection', key, none)).toBe(false);
      expect(isWdoFieldVisible('wdo_inspection', key, { ...none, [key]: 'Frass by the door' })).toBe(true);
      expect(isWdoFieldVisible('wdo_inspection', key, { wdo_finding: 'Visible evidence of WDO observed' })).toBe(true);
    }
  });
});
