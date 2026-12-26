import { describe, expect, it } from 'vitest';
import { customerLawnPick, hydratedLawnTreatment, lawnTreatmentBlock, linkedLawnTreatment } from './oneTimeLawnTreatment';
import { openQuestion, serviceAt, serviceByKey } from './estimateServiceCatalog';

describe('one-time lawn treatment', () => {
  it.each([
    ['One-Time Lawn Weed Control', 'WEED'],
    ['One-Time Pest Control + One-Time Lawn Fertilization', 'FERT'],
    ['One-Time Lawn Insect Control', 'PEST'],
    ['One-Time Lawn Fungus Control', 'FUNGICIDE'],
  ])('%s is the customer picking %s', (interest, value) => {
    expect(customerLawnPick(interest).value).toBe(value);
  });

  it('a request that names no treatment is nobody\'s pick', () => {
    expect(customerLawnPick('One-Time Lawn Care')).toBeNull();
    expect(customerLawnPick(undefined)).toBeNull();
  });

  it('holds the price until somebody picks, on both estimate screens', () => {
    const service = serviceByKey('svcOnetimeLawn');
    const form = { svcOnetimeLawn: true, otLawnType: '' };
    expect(lawnTreatmentBlock(form, false)).toBe('Pick a treatment to get the price.');
    expect(openQuestion(service, form, new Set()).options.map((o) => o.label)).toEqual(['Weeds', 'Fertilizer', 'Insects', 'Fungus']);
    expect(lawnTreatmentBlock({ ...form, otLawnType: 'WEED' }, false)).toBe('');
    expect(openQuestion(service, { ...form, otLawnType: 'WEED' }, new Set())).toBeNull();
    // A commercial lawn goes to the office for a quote either way.
    expect(lawnTreatmentBlock(form, true)).toBe('');
    expect(openQuestion(serviceAt(service, true), form, new Set())).toBeNull();
  });

  it('a linked lead brings its pick, and never replaces one staff made', () => {
    const insects = 'One-Time Lawn Insect Control';
    expect(linkedLawnTreatment({}, insects)).toBe('PEST');
    expect(linkedLawnTreatment({ otLawnType: 'WEED', leadServiceInterest: '' }, insects)).toBe('WEED');
    // Another lead, or none: the last lead's pick does not carry over.
    expect(linkedLawnTreatment({ otLawnType: 'PEST', leadServiceInterest: insects }, 'One-Time Lawn Fungus Control')).toBe('FUNGICIDE');
    expect(linkedLawnTreatment({ otLawnType: 'PEST', leadServiceInterest: insects }, '')).toBe('');
  });

  it('reads the old Fertilizer default as unpicked unless the visit was sold', () => {
    expect(hydratedLawnTreatment(null)).toEqual({});
    expect(hydratedLawnTreatment({ otLawnType: 'FERT' })).toEqual({ otLawnType: '' });
    expect(hydratedLawnTreatment({ otLawnType: 'FERT', leadServiceInterest: 'One-Time Lawn Weed Control' })).toEqual({ otLawnType: 'WEED' });
    expect(hydratedLawnTreatment({ svcOnetimeLawn: true })).toEqual({ otLawnType: 'FERT' });
    expect(hydratedLawnTreatment({ svcOnetimeLawn: true, otLawnType: 'PEST' })).toEqual({ otLawnType: 'PEST' });
  });
});
