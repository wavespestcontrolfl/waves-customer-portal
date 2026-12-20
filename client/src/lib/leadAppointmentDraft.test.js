import { describe, expect, it } from 'vitest';
import { appointmentStartTimes, leadAppointmentDraft, withAppointmentService } from './leadAppointmentDraft';

const services = [
  { id: 'lawn', name: 'Lawn Care', service_key: 'lawn_care' },
  { id: 'lawn-tree', name: 'Lawn + Tree & Shrub', service_key: 'lawn_tree_combo' },
  { id: 'bee', name: 'Bee / Wasp Nest Removal', service_key: 'bee_wasp' },
  { id: 'mosquito', name: 'Mosquito Control', service_key: 'mosquito' },
];
const draft = (service_interest, rows = services) => leadAppointmentDraft({ id: 'lead-qa', service_interest }, rows);

describe('the service an Add appointment form opens with', () => {
  it('books the catalog row whose own name holds a plus, not its first word', () => {
    expect(draft('Lawn + Tree & Shrub + Mosquito Control Service')).toMatchObject({ serviceId: 'lawn-tree', serviceType: 'Lawn + Tree & Shrub' });
  });

  it('sheds later services until one matches', () => {
    expect(draft('Lawn Care + Bed Bug Treatment')).toMatchObject({ serviceId: 'lawn', serviceType: 'Lawn Care' });
  });

  it('matches a stored label that is longer than its catalog row', () => {
    expect(draft('Bee / Wasp Nest Removal Service')).toMatchObject({ serviceId: 'bee' });
  });

  it('never takes the row of a later service for a composed label', () => {
    expect(draft('Pressure Washing + Mosquito Control Service')).toMatchObject({ serviceId: '', serviceType: 'Pressure Washing' });
  });

  it('keeps a plus-named service whole when the catalog has no row for it', () => {
    expect(draft('Lawn + Tree & Shrub + Termite Service', [])).toMatchObject({ serviceId: '', serviceType: 'Lawn + Tree & Shrub' });
  });

  it('opens empty for a lead with no service', () => {
    expect(draft(null)).toMatchObject({ leadId: 'lead-qa', date: '', time: '', serviceId: '', serviceType: '', technicianId: '', notes: '' });
  });

  it('keeps the lead as it was when the form opened', () => {
    const lead = { id: 'lead-qa', status: 'new', converted_at: null };
    expect(leadAppointmentDraft(lead, services).lead).toBe(lead);
  });
});

describe('the start times a service can take', () => {
  const rows = [{ id: 'short', name: 'Pest' }, { id: 'long', name: 'Termite', default_duration_minutes: 150 }];
  const span = (serviceId) => { const times = appointmentStartTimes(serviceId, rows); return [times[0].label, times.at(-1).label]; };

  it('ends every visit by 8 PM', () => {
    expect(span('short')).toEqual(['6:00 AM', '7:00 PM']);
    expect(span('')).toEqual(['6:00 AM', '7:00 PM']);
    expect(span('long')).toEqual(['6:00 AM', '5:00 PM']);
  });

  it('drops a start time that the next service is too long for, and keeps one that fits', () => {
    const form = { serviceId: 'short', time: '19:00', notes: 'gate' };
    expect(withAppointmentService(form, 'long', rows, {})).toEqual({ serviceId: 'long', serviceType: 'Termite', time: '', notes: 'gate' });
    expect(withAppointmentService({ ...form, time: '09:00' }, 'long', rows, {}).time).toBe('09:00');
    expect(withAppointmentService(form, '', rows, { service_interest: 'Ants' })).toMatchObject({ serviceType: 'Ants', time: '19:00' });
  });
});
