import { describe, expect, it } from 'vitest';
import { bookLeadAppointment, appointmentStartTimes, leadAppointmentDraft, withAppointmentService } from './leadAppointmentDraft';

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
    expect(draft(null)).toMatchObject({ leadId: 'lead-qa', date: '', time: '', serviceId: '', serviceType: '', technicianId: 'auto', notes: '' });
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

describe("bookLeadAppointment", () => {
  const refusal = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
  const emailMatch = refusal("EMAIL_MATCH_CONFIRM", { match: { name: "Synthetic Owner", emailMasked: "s***@example.invalid", accountId: "account-1" } });
  const severalMatches = refusal("EMAIL_MATCH_AMBIGUOUS", { candidates: [{ name: "Synthetic One", emailMasked: "a***@example.invalid" }, { name: "Synthetic Two" }] });
  const phoneMatch = refusal("PHONE_MATCH_CONFIRM", { match: { name: "Synthetic Phone", phoneMasked: "***0101" } });
  // Each server answer in turn, and the staff member's yes or no to each question.
  async function book(serverAnswers, staffAnswers = []) {
    const sent = [];
    const asked = [];
    const result = await bookLeadAppointment(
      async (choice) => {
        sent.push(choice);
        const answer = serverAnswers[sent.length - 1];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      async (message, { confirmLabel }) => {
        asked.push([confirmLabel, message]);
        return staffAnswers[asked.length - 1];
      },
    ).catch((error) => error);
    return { result, sent, buttons: asked.map(([label]) => label), messages: asked.map(([, message]) => message) };
  }
  const booked = { warnings: [] };
  const separate = { attachToAccountId: null, createSeparateAccount: true };

  it("asks nothing when no customer matches", async () => {
    expect(await book([booked])).toEqual({ result: booked, sent: [{}], buttons: [], messages: [] });
  });

  it("attaches to the matched customer only after a yes", async () => {
    const { result, sent, buttons, messages } = await book([emailMatch, booked], [true]);
    expect(result).toBe(booked);
    expect(sent).toEqual([{}, { attachToAccountId: "account-1" }]);
    expect(buttons).toEqual(["Attach to customer"]);
    expect(messages[0]).toContain("Synthetic Owner (s***@example.invalid)");
  });

  it("makes a separate customer only after its own yes", async () => {
    const { result, sent, buttons } = await book([emailMatch, booked], [false, true]);
    expect(result).toBe(booked);
    expect(sent).toEqual([{}, separate]);
    expect(buttons).toEqual(["Attach to customer", "Create customer"]);
  });

  it.each([
    ["the email match", [emailMatch], [false, false], 1],
    ["several matches", [severalMatches], [false], 1],
    ["the phone match", [emailMatch, phoneMatch], [false, true, false], 2],
  ])("books nothing after a no to %s", async (_name, server, staff, requests) => {
    const { result, sent } = await book(server, staff);
    expect(result).toBeNull();
    expect(sent).toHaveLength(requests);
  });

  it("names every match and never offers to attach when there are several", async () => {
    const { result, sent, buttons, messages } = await book([severalMatches, booked], [true]);
    expect(result).toBe(booked);
    expect(sent).toEqual([{}, separate]);
    expect(buttons).toEqual(["Create customer"]);
    expect(messages[0]).toContain("Synthetic One (a***@example.invalid)\nSynthetic Two (email hidden)");
  });

  it("asks once more when the phone belongs to a customer", async () => {
    const { result, sent, messages } = await book([emailMatch, phoneMatch, booked], [false, true, true]);
    expect(result).toBe(booked);
    expect(sent).toEqual([{}, separate, { ...separate, ignorePhoneMatch: true }]);
    expect(messages[2]).toContain("Synthetic Phone, ***0101");
  });

  it.each(["EMAIL_MATCH_ADMIN_REQUIRED", "PHONE_MATCH_CONFIRM", undefined])("hands any other refusal (%s) to the caller without a question", async (code) => {
    const error = refusal(code);
    expect(await book([error])).toEqual({ result: error, sent: [{}], buttons: [], messages: [] });
  });
});
