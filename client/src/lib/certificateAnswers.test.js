import { describe, expect, it } from 'vitest';
import { certificateBoxes, certificateIssue, followingAnswers, slabFeet, trenchAnswers } from './certificateAnswers';
import { warrantyRenewalDate } from './pretreatWarrantyValues';
import projectTypes from '../../../server/services/project-types';

const fields = projectTypes.PROJECT_TYPES.pre_treatment_termite_certificate.findingsFields;

describe('slab certificate boxes', () => {
  it('shows every box that holds an answer, so nothing prints unseen', () => {
    const { shows } = certificateBoxes(Object.fromEntries(fields.map(({ key }) => [key, 'x'])), fields);
    expect(fields.filter(({ key }) => !shows(key))).toEqual([]);
  });

  it('shows the whole final exterior record when one part of it is filled in', () => {
    const { shows } = certificateBoxes({ final_exterior_date: '2027-02-01' }, fields);
    expect(shows('final_exterior_applicator_name')).toBe(true);
    expect(certificateBoxes({}, fields).shows('final_exterior_date')).toBe(false);
  });

  it('asks a bait job for its feet, not for a trench', () => {
    const boxes = certificateBoxes({ product_name: 'Trelona ATBS', treatment_method: 'Bait system' }, fields);
    expect([boxes.asksTrench, boxes.shows('linear_feet'), boxes.shows('gallons_applied')]).toEqual([false, true, false]);
  });

  it('keeps asking how it was treated when it does not know the product', () => {
    const asks = (product_name, treatment_method) => certificateBoxes({ product_name, treatment_method }, fields).asksMethod;
    expect([asks('New Brand 9', ''), asks('New Brand 9', 'Bait system'), asks('Termidor SC', '')]).toEqual([true, true, true]);
    expect(asks('Termidor SC', 'Soil barrier (chemical)')).toBe(false);
  });

  it('keeps answers already in the trench boxes', () => {
    expect(trenchAnswers({ trench_depth_ft: '2' }, 'Yes')).toEqual({ linear_feet: '', foundation_type: 'Slab-on-grade', trench_depth_ft: '2' });
    expect(trenchAnswers({ square_footage: '2,400 sq ft' }, 'Yes').linear_feet).toBe('215');
    expect(trenchAnswers({ square_footage: '2400', linear_feet: '190' }, 'Yes').linear_feet).toBe('190');
    expect(certificateIssue({ trench_depth_ft: '2' })).toMatch(/feet around the slab/);
    expect(certificateIssue({ trench_depth_ft: '2', linear_feet: '200' })).toBe('');
  });

  it('moves the worked-out feet with the slab’s size, never the feet somebody entered', () => {
    const trench = { square_footage: '2400', linear_feet: '215', foundation_type: 'Slab-on-grade' };
    expect(followingAnswers(trench, 'square_footage', '1500')).toEqual({ linear_feet: String(slabFeet('1500').feet) });
    expect(followingAnswers(trench, 'square_footage', '')).toEqual({ linear_feet: '' });
    expect(followingAnswers({ ...trench, square_footage: '', linear_feet: '' }, 'square_footage', '2400')).toEqual({ linear_feet: '215' });
    expect(followingAnswers({ ...trench, linear_feet: '190' }, 'square_footage', '1500')).toEqual({});
    expect(followingAnswers({ square_footage: '' }, 'square_footage', '2400')).toEqual({});
  });

  it('dates the renewal at the end of the plan, and only for a plan', () => {
    expect(warrantyRenewalDate('2028-02-29', 'Builder 1-year, renewable yearly to year 5')).toBe('2029-02-28');
    expect(warrantyRenewalDate('2026-12-24', 'Renewable 5-year retreatment bond')).toBe('2031-12-24');
    expect(warrantyRenewalDate('2026-12-24', 'Addition to an existing building (no warranty required)')).toBe('');
  });
});
