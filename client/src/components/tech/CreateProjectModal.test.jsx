// @vitest-environment jsdom
/**
 * WDO Complete Service sheet — inspection date + Property & scope prefill.
 *
 * Date: the sheet must show the linked visit's calendar date. Callers have
 * passed both 'YYYY-MM-DD' and full ISO timestamps (a Postgres DATE
 * serialized at UTC midnight); a raw timestamp is invalid for a date input,
 * which silently blanks the field on iOS and saves the raw string.
 *
 * Prefill: the manufactured/mobile construction mapping
 * (customers.property_type) and the inspection fee (the linked visit's NET
 * price) seed blank fields only — hand-typed values always win. The retired
 * structure-footprint helper is not rendered; WDO pricing is flat by default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';

vi.mock('./WdoIntelligenceBar', () => ({
  default: (props) => (
    <div data-testid="wdo-intel-mock" data-project-id={props.projectId || ''}>
      <button type="button" onClick={() => props.onProfileLoaded?.({ foundationType: 'Slab', yearBuilt: 2015 })}>mock-load-profile</button>
      <button type="button" onClick={() => props.onHistoryLoaded?.({ previousTreatment: 'no', permits: [] })}>mock-load-history</button>
    </div>
  ),
}));
// A non-interactive stub: data-disabled mirrors the prop, and a click on it
// stands in for a transcript chunk arriving from the browser.
vi.mock('./DictationButton', () => ({
  default: (props) => (
    <span data-testid="dictation-mock" data-disabled={props.disabled ? 'true' : 'false'} onClick={() => props.onAppend('late spoken words')} />
  ),
}));
vi.mock('../AddressAutocomplete', () => ({ default: () => null }));
// jsdom has no canvas. The form reads the signature from the pad through captureRef.
const pad = vi.hoisted(() => ({ read: null, clear: null }));
vi.mock('./WdoSignaturePad', () => ({
  default: ({ captureRef, defaultSignerName, defaultSignerIdCard }) => {
    captureRef.current = pad;
    return <div data-testid="sign-pad" data-signer={defaultSignerName} data-idcard={defaultSignerIdCard} />;
  },
}));

// The shared confirm popup, answered by the stubbed `confirm` below. The send-safety suite taps the real one.
vi.mock('../ui', async (importOriginal) => ({
  ...(await importOriginal()),
  useConfirmDialog: () => [async (question) => confirm(question), null],
}));

import { etDateString } from '../../lib/timezone';
import { slabFeet } from '../../lib/certificateAnswers';
import { warrantyRenewalDate } from '../../lib/pretreatWarrantyValues';
import CreateProjectModal, { wdoFeeSeedFromVisit } from './CreateProjectModal';
import * as projectTypesModule from '../../../../server/services/project-types.js';

const PROJECT_TYPES = projectTypesModule.PROJECT_TYPES
  || projectTypesModule.default?.PROJECT_TYPES;

const baseCustomer = {
  id: 9,
  first_name: 'Mike',
  last_name: 'Padil',
  phone: '+18138133734',
  address_line1: '15766 High Bell Pl',
  city: 'Bradenton',
  state: 'FL',
  zip: '34212',
  property_type: 'Single Family Residential',
  property_sqft: 2200,
};

let customerPayload;

function jsonResponse(payload) {
  return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
}

function deferred() {
  let resolve;
  return { promise: new Promise((done) => { resolve = done; }), resolve };
}

const INK = { signature: 'data:image/png;base64,ink', signer_name: 'Adam Benetti', signer_id_card: 'JE362022' };

beforeEach(() => {
  pad.read = vi.fn(() => INK);
  pad.clear = vi.fn();
  customerPayload = { ...baseCustomer };
  vi.stubGlobal('confirm', vi.fn(() => true));
  vi.stubGlobal('fetch', vi.fn((url) => {
    const u = String(url);
    if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
    if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
    return jsonResponse({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// The sheet portals to document.body, so queries go through document, not
// the render container.
function renderWdoSheet(overrides = {}) {
  return render(
    <CreateProjectModal
      theme="light"
      presentation="sheet"
      defaultCustomerId="9"
      defaultCustomerLabel="Mike Padil"
      defaultScheduledServiceId="55"
      defaultProjectDate="2026-07-16"
      defaultInspectionFee={175}
      defaultProjectType="wdo_inspection"
      allowedProjectTypes={['wdo_inspection']}
      allowInvoiceCompletion
      onClose={() => {}}
      onCreated={() => {}}
      {...overrides}
    />,
  );
}

const field = (key) => document.querySelector(`#create-project-wdo_inspection-${key}`);
const dateInput = () => document.querySelector('input[type="date"]');
// Every box the send would ask about is filled in, so nothing stands between the tap and the save.
const reportNoSigns = () => {
  answer('wdo_finding', 'None visible');
  fireEvent.change(field('structures_inspected'), { target: { value: 'Main home' } });
  fireEvent.change(field('inaccessible_areas'), { target: { value: 'None' } });
};
const signatures = () => fetch.mock.calls.filter(([url, opts]) => String(url).endsWith('/wdo-signature') && opts?.method === 'POST');
// The office says No to the first question, so the signed report waits under the form with its ways to send.
async function stopBeforeSending(button) {
  confirm.mockReturnValue(false);
  fireEvent.click(screen.getByRole('button', { name: button }));
  await screen.findByRole('button', { name: 'Edit' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' }).disabled).toBe(false));
  confirm.mockReset();
  confirm.mockReturnValue(true);
}
// The camera, then the library, of one text box.
const answer = (key, name) => fireEvent.click(within(field(key)).getByRole('button', { name }));
const boxPhotoInputs = (key) => Array.from(field(key).closest('.tech-tap').querySelectorAll('input[type="file"]'));
const scrim = () => screen.getByRole('dialog').firstChild;

async function queueReportPhoto(name = 'evidence.jpg') {
  await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
  const libraryInputs = document.querySelectorAll('input[type="file"]:not([capture])');
  const libraryInput = libraryInputs[libraryInputs.length - 1];
  const file = new File(['photo'], name, { type: 'image/jpeg' });
  fireEvent.change(libraryInput, { target: { files: [file] } });
  await screen.findByText(name);
}

describe('CreateProjectModal WDO inspection date', () => {
  it('exposes a named Complete Service dialog', async () => {
    renderWdoSheet();
    expect(await screen.findByRole('dialog', { name: 'Complete Service Report' })).toBeTruthy();
  });

  it('shows the visit date passed as YYYY-MM-DD', async () => {
    renderWdoSheet();
    await waitFor(() => expect(dateInput()).toBeTruthy());
    expect(dateInput().value).toBe('2026-07-16');
  });

  it('takes the date part of an ISO-timestamp default instead of blanking the input', async () => {
    renderWdoSheet({ defaultProjectDate: '2026-07-16T00:00:00.000Z' });
    await waitFor(() => expect(dateInput()).toBeTruthy());
    expect(dateInput().value).toBe('2026-07-16');
  });
});

describe('CreateProjectModal WDO Property & scope prefill', () => {
  it('prefills the fee from the visit price and omits the retired footprint helper', async () => {
    customerPayload.property_sqft = 8000;
    renderWdoSheet();
    await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
    await waitFor(() => expect(field('inspection_fee').value).toBe('175'));
    expect(field('structure_sqft')).toBeNull();
    // Construction is not derivable for a single-family home — never guessed.
    expect(field('structure_type').value).toBe('');
  });

  it('offers both camera and photo-library sources for prior-treatment extraction', async () => {
    renderWdoSheet();
    await waitFor(() => expect(field('previous_treatment_notes')).toBeTruthy());
    const [camera, library] = boxPhotoInputs('previous_treatment_notes');
    expect(camera).toBeTruthy();
    expect(camera.getAttribute('capture')).toBe('environment');
    expect(library).toBeTruthy();
    expect(library.hasAttribute('capture')).toBe(false);
    const photoCategory = Array.from(document.querySelectorAll('select'))
      .find((select) => Array.from(select.options).some((option) => option.value === 'wdo_evidence'));
    expect(photoCategory.value).toBe('other');
  });

  it('starts with the usual answers, and reads them back above the signature', async () => {
    renderWdoSheet();
    const pressed = (key) => field(key) && within(field(key)).queryByRole('button', { pressed: true })?.textContent;
    // The answers come one render after the fields.
    await waitFor(() => expect(pressed('previous_treatment_evidence')).toBe('No'));
    expect(pressed('treated_at_inspection')).toBe('No');
    expect(field('notice_location').value).toBe('Electrical Panel');
    // The licensee's own finding and the areas they looked at are never filled in for them.
    expect(pressed('wdo_finding')).toBeUndefined();
    expect(field('inspection_scope').value).toBe('');
    screen.getByText('Your answers: signs of WDO not answered · previous treatment no · treated today no · notice at electrical panel');
    reportNoSigns();
    screen.getByText(/^Your answers: none visible/);
    expect(screen.queryByRole('button', { name: 'Fill from customer' })).toBeNull();
  });

  it('turns previous treatment to Yes when a photo shows one', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => (String(url).includes('/admin/projects/wdo-treatment-photo')
      ? jsonResponse({ suggestedFindings: { previous_treatment_evidence: 'Yes', previous_treatment_notes: 'Treated in 2022' } })
      : baseFetch(url, opts))));
    renderWdoSheet();
    await waitFor(() => expect(field('previous_treatment_notes')).toBeTruthy());
    fireEvent.change(boxPhotoInputs('previous_treatment_notes')[0], { target: { files: [new File(['p'], 's.jpg', { type: 'image/jpeg' })] } });
    await screen.findByText(/^Your answers: .*previous treatment yes/);
    expect(field('previous_treatment_notes').value).toBe('Treated in 2022');
  });

  it('files a photo taken in a box under that box', async () => {
    renderWdoSheet();
    await waitFor(() => expect(field('inaccessible_areas')).toBeTruthy());
    fireEvent.change(boxPhotoInputs('inaccessible_areas')[1], { target: { files: [new File(['p'], 'attic.jpg', { type: 'image/jpeg' })] } });
    const row = (await screen.findByText('attic.jpg')).closest('.grid');
    expect(row.textContent).toMatch(/inaccessible area/);
  });

  it('keeps a technician-edited photo caption when AI extraction finishes later', async () => {
    let resolveExtraction;
    const extraction = new Promise((resolve) => { resolveExtraction = resolve; });
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/wdo-treatment-photo')) return extraction;
      return baseFetch(url, opts);
    }));
    renderWdoSheet();
    await waitFor(() => expect(field('previous_treatment_notes')).toBeTruthy());
    const file = new File(['photo'], 'sticker.jpg', { type: 'image/jpeg' });
    fireEvent.change(boxPhotoInputs('previous_treatment_notes')[1], {
      target: { files: [file] },
    });
    const caption = await screen.findByLabelText('Photo description for sticker.jpg');
    fireEvent.change(caption, { target: { value: 'Technician verified sticker at garage entry' } });
    resolveExtraction({
      ok: true,
      json: () => Promise.resolve({
        suggestedFindings: { previous_treatment_evidence: 'Yes', previous_treatment_notes: 'Treated in 2022' },
      }),
    });
    await screen.findByText(/Extracted from photo/);
    expect(screen.getByLabelText('Photo description for sticker.jpg').value)
      .toBe('Technician verified sticker at garage entry');
  });

  it('maps a manufactured/mobile property_type onto the construction select', async () => {
    customerPayload.property_type = 'Manufactured Home';
    renderWdoSheet();
    await waitFor(() => expect(field('structure_type')).toBeTruthy());
    await waitFor(() => expect(field('structure_type').value).toBe('Manufactured / Mobile Home'));
  });

  it('leaves the fee blank when the visit carries no price', async () => {
    renderWdoSheet({ defaultInspectionFee: '' });
    await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
    // Contact autofill has landed by now — the fee stays untouched.
    await waitFor(() => expect(field('requested_by').value).toContain('Mike Padil'));
    expect(field('inspection_fee').value).toBe('');
  });

  it('seeds an explicit "0" for a $0-booked visit — the no-charge statement', async () => {
    // Distinct from '' (no price known): the server reads "0" as no-charge
    // and refuses to bill it, instead of the $250 blank-fee default.
    renderWdoSheet({ defaultInspectionFee: 0 });
    await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
    await waitFor(() => expect(field('inspection_fee').value).toBe('0'));
  });
});

describe('CreateProjectModal queued-photo exits', () => {
  it('locks browser departure while queued photos cannot be persisted', async () => {
    const onPendingPhotosChange = vi.fn();
    const view = renderWdoSheet({ onPendingPhotosChange });
    await queueReportPhoto();

    await waitFor(() => expect(onPendingPhotosChange).toHaveBeenLastCalledWith(true));
    const pending = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(pending);
    expect(pending.defaultPrevented).toBe(true);

    view.unmount();
    expect(onPendingPhotosChange).toHaveBeenLastCalledWith(false);
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
  });

  it('keeps queued photos open when the tech cancels close from the header, scrim, or Escape', async () => {
    const onClose = vi.fn();
    const confirmClose = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmClose);
    renderWdoSheet({ onClose });
    await queueReportPhoto();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(scrim());
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(confirmClose).toHaveBeenCalledTimes(3);
    expect(confirmClose).toHaveBeenCalledWith('Discard unsaved report edits?');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('evidence.jpg')).toBeTruthy();
  });
});

describe('the WDO form looks up its property by itself', () => {
  const TREATED = { previousTreatment: 'yes', confidence: 'high', treatmentNotes: 'Tented for drywood termites in 2019.', permits: [{ type: 'Roof', date: '2020' }] };
  const lookups = () => fetch.mock.calls.map(([url]) => String(url)).filter((url) => /wdo-(intelligence|history)$/.test(url));
  const pressed = () => within(field('previous_treatment_evidence')).getByRole('button', { pressed: true }).textContent;

  function open({ history = TREATED, wait, on = true, saved } = {}) {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES, wdoAutoLookup: on });
      if (u.endsWith('/wdo-intelligence')) return jsonResponse({ propertyProfile: { yearBuilt: 1999 }, suggestedFindings: { structure_type: 'Wood Frame', inspection_scope: 'Attic' } });
      if (u.endsWith('/wdo-history')) return Promise.resolve(wait).then(() => (history ? jsonResponse({ history }) : { ok: false, json: async () => ({ error: 'x' }) }));
      if (saved && u.endsWith('/admin/projects/p-1')) return jsonResponse({ project: saved, photos: [] });
      return base(url, opts);
    });
    renderWdoSheet(saved ? { resumeProjectId: 'p-1' } : {});
    return waitFor(() => expect(field('property_address').value).toContain('High Bell'));
  }

  it('fills the construction and a treatment on record, once, and leaves what only the licensee knows', async () => {
    await open();
    await screen.findByText('Records show a past treatment. Check it before you sign.');
    expect(pressed()).toBe('Yes');
    expect(field('previous_treatment_notes').value).toBe('Per property records: Tented for drywood termites in 2019.');
    await waitFor(() => expect(field('structure_type').value).toBe('Wood Frame'));
    expect(field('inspection_scope').value).toBe('');
    expect(field('comments').value).toBe('');
    expect(pad.clear).toHaveBeenCalled();
    expect(lookups()).toHaveLength(2);
    expect(screen.queryByText('mock-load-profile')).toBeNull();
  });

  it('never changes an answer the licensee already tapped', async () => {
    const gate = deferred();
    await open({ wait: gate.promise });
    await waitFor(() => expect(field('structure_type').value).toBe('Wood Frame'));
    pad.clear.mockClear();
    answer('previous_treatment_evidence', 'No');
    gate.resolve();
    await screen.findByText(/^Records show a past treatment/);
    expect(pressed()).toBe('No');
    expect(field('previous_treatment_notes').value).toBe('');
    expect(pad.clear).not.toHaveBeenCalled();
  });

  it.each([
    ['a guess', { ...TREATED, confidence: 'low' }, /^Records may show a past treatment/],
    ['nothing found', { previousTreatment: 'no' }, /^No past treatment found/],
    ['no clear answer', { previousTreatment: 'unknown' }, /^Records do not say/],
    ['a failed lookup', null, /^Could not check records/],
  ])('says so and keeps No after %s', async (_name, history, line) => {
    await open({ history });
    await screen.findByText(line);
    expect(pressed()).toBe('No');
    expect(field('previous_treatment_notes').value).toBe('');
  });

  it('drops an answer about an address that was changed meanwhile', async () => {
    const gate = deferred();
    await open({ wait: gate.promise });
    await screen.findByText(/^Checking records/);
    fireEvent.change(field('property_address'), { target: { value: '2 Other Road' } });
    gate.resolve();
    await waitFor(() => expect(screen.queryByText(/^Checking records/)).toBeNull());
    expect(pressed()).toBe('No');
    expect(lookups()).toHaveLength(2);
  });

  it('clears a signature drawn before the construction was filled in', async () => {
    await open({ history: { previousTreatment: 'no' } });
    await waitFor(() => expect(field('structure_type').value).toBe('Wood Frame'));
    expect(pressed()).toBe('No');
    expect(pad.clear).toHaveBeenCalledTimes(1);
  });

  it('still warns of a possible past treatment when the report is opened again', async () => {
    const saved = {
      id: 'p-1', status: 'draft', project_type: 'wdo_inspection', project_date: '2026-07-16', property_profile: { yearBuilt: 1999 },
      wdo_history: { ...TREATED, confidence: 'low' }, findings: { property_address: '15766 High Bell Pl', previous_treatment_evidence: 'No' },
    };
    await open({ saved });
    await screen.findByText(/^Records may show a past treatment/);
    expect(pressed()).toBe('No');
    expect(field('previous_treatment_notes').value).toBe('');
    expect(lookups()).toHaveLength(0);
  });

  it.each(['a saved report', 'a draft on this phone'])('keeps the No in %s that has no lookup yet, and says what the records show', async (kind) => {
    const findings = { property_address: '15766 High Bell Pl', previous_treatment_evidence: 'No' };
    if (kind === 'a saved report') {
      await open({ saved: { id: 'p-1', status: 'draft', project_type: 'wdo_inspection', project_date: '2026-07-16', findings } });
    } else {
      const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => (
        key.startsWith('waves_project_draft_') ? JSON.stringify({ projectType: 'wdo_inspection', customerId: '9', findings }) : null));
      await open();
      fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
      read.mockRestore();
    }
    await screen.findByText(/^Records show a past treatment/);
    expect(pressed()).toBe('No');
    expect(field('previous_treatment_notes').value).toBe('');
  });

  it('does not pay again for a saved report, or run at all while switched off', async () => {
    const saved = {
      id: 'p-1', status: 'draft', project_type: 'wdo_inspection', project_date: '2026-07-16', property_profile: { yearBuilt: 1999 }, wdo_history: TREATED,
      findings: { property_address: '15766 High Bell Pl', previous_treatment_evidence: 'No' },
    };
    await open({ saved });
    expect(pressed()).toBe('No');
    expect(lookups()).toHaveLength(0);
    cleanup();
    await open({ on: false });
    expect(screen.getByText('mock-load-profile')).toBeTruthy();
    expect(lookups()).toHaveLength(0);
  });
});

describe('wdoFeeSeedFromVisit', () => {
  it('seeds the net visit price for a single-line WDO visit', () => {
    expect(wdoFeeSeedFromVisit({ estimatedPrice: 150, serviceAddons: [] })).toBe(150);
  });

  it('seeds nothing when the visit has a billable add-on — estimatedPrice is the group total', () => {
    // $175 WDO + $80 add-on: the auto-invoice bills inspection_fee as a
    // single WDO line, so the $255 total must never seed the fee (Codex P1).
    expect(wdoFeeSeedFromVisit({
      estimatedPrice: 255,
      serviceAddons: [{ serviceName: 'Rodent exclusion check', estimatedPrice: 80 }],
    })).toBe('');
    expect(wdoFeeSeedFromVisit({
      estimatedPrice: 255,
      serviceAddons: [{ serviceName: 'Rodent exclusion check', hasBillablePrice: true }],
    })).toBe('');
  });

  it('seeds primaryLinePrice when the visit has a billable add-on and no appointment-level discount (B-25)', () => {
    expect(wdoFeeSeedFromVisit({
      primaryLinePrice: 175,
      estimatedPrice: 255,
      serviceAddons: [{ serviceName: 'Rodent exclusion check', estimatedPrice: 80 }],
    })).toBe(175);
  });

  it('seeds nothing when a billable-addon visit also carries an appointment-level discount (B-25)', () => {
    expect(wdoFeeSeedFromVisit({
      primaryLinePrice: 175,
      estimatedPrice: 230,
      discountAmount: 25,
      serviceAddons: [{ serviceName: 'Rodent exclusion check', estimatedPrice: 80 }],
    })).toBe('');
  });

  it('seeds nothing when a billable-addon visit omits discountAmount and estimatedPrice is below gross sum (P0 #2)', () => {
    expect(wdoFeeSeedFromVisit({
      primaryLinePrice: 175,
      estimatedPrice: 230,
      serviceAddons: [{ serviceName: 'Rodent exclusion check', estimatedPrice: 80 }],
    })).toBe('');
  });

  it('still seeds when add-ons carry no dollars', () => {
    expect(wdoFeeSeedFromVisit({
      estimatedPrice: 175,
      serviceAddons: [{ serviceName: 'Free re-check', estimatedPrice: 0 }],
    })).toBe(175);
  });

  it('seeds nothing when the visit has no price', () => {
    expect(wdoFeeSeedFromVisit({ estimatedPrice: null, serviceAddons: [] })).toBe('');
    expect(wdoFeeSeedFromVisit(undefined)).toBe('');
  });

  it('passes an explicit $0 booking through as numeric 0 (no-charge)', () => {
    expect(wdoFeeSeedFromVisit({ estimatedPrice: 0, serviceAddons: [] })).toBe(0);
  });
});

describe('CreateProjectModal WDO one-page create-and-sign', () => {
  let detailPayload;

  beforeEach(() => {
    detailPayload = {
      wdo_applicator: { name: 'Adam Benetti', idCardNo: 'JE362022' },
      wdo_signature: null,
    };
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (u.includes('/admin/customers/9/cards')) return jsonResponse({ cards: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } });
      }
      if (u.includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) {
          return jsonResponse({ invoice: { id: null, total: 250, created: true } });
        }
        return jsonResponse({
          sent: true,
          invoice: { id: 'inv-1', invoice_number: 'INV-1001', total: 250 },
        });
      }
      if (u.includes('/admin/projects/p-1/close')) {
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection', status: 'closed' } });
      }
      if (u.endsWith('/admin/projects/p-1/send')) return jsonResponse({ sent: true });
      if (u.includes('/admin/projects/p-1')) return jsonResponse({ project: detailPayload });
      return jsonResponse({});
    }));
  });

  async function saveIntoSignStep(callbacks) {
    renderWdoSheet(callbacks);
    await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
    reportNoSigns();
    await stopBeforeSending('Sign and send report');
  }

  it('signs and saves with one tap, and the locked form stays in view until it is sent', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await saveIntoSignStep({ onCreated, onClose });

    // The parent (which unmounts the modal from onCreated) must not have
    // been told yet — the tech is still signing.
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(signatures().map(([url, opts]) => [String(url).replace(/^.*(?=\/admin)/, ''), JSON.parse(opts.body)]))
      .toEqual([['/admin/projects/p-1/wdo-signature', INK]]);
    // The form is still there, locked: no second screen.
    expect(field('inspection_fee').matches(':disabled')).toBe(true);
    expect(screen.getByTestId('sign-pad')).toBeTruthy();
  });

  it('uploads a queued photo before save and does not warn when closing the saved sign step', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    const onPendingPhotosChange = vi.fn();
    renderWdoSheet({ onCreated, onClose, onPendingPhotosChange });
    await queueReportPhoto('saved-evidence.jpg');
    reportNoSigns();
    await stopBeforeSending('Sign and send report');
    expect(fetch.mock.calls.some(([url, opts]) => (
      String(url).includes('/admin/projects/p-1/photos') && opts?.method === 'POST'
    ))).toBe(true);
    await waitFor(() => expect(onPendingPhotosChange).toHaveBeenLastCalledWith(false));
    const saved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }), { savedForLater: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('hands off the saved project when a failed photo upload is discarded', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    fetch.mockImplementation((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/p-1/photos') && opts.method === 'POST') {
        return Promise.resolve({ ok: false, json: async () => ({ error: 'storage unavailable' }) });
      }
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } });
      }
      return jsonResponse({});
    });
    renderWdoSheet({ onCreated, onClose });
    await queueReportPhoto('retry-evidence.jpg');
    reportNoSigns();

    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    await screen.findByText(/Project draft was saved, but some photos did not upload/);
    expect(onCreated).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(confirm).toHaveBeenCalledWith('Discard unsaved report edits?');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }), { savedForLater: true });
  });

  it('preserves a photo selected while an earlier upload is in flight', async () => {
    const onPendingPhotosChange = vi.fn();
    const originalFetch = fetch.getMockImplementation();
    let finishFirstUpload;
    const firstUpload = new Promise((resolve) => { finishFirstUpload = resolve; });
    let uploadCount = 0;
    fetch.mockImplementation((url, opts = {}) => {
      const requestUrl = String(url);
      if (requestUrl.includes('/admin/projects/p-1/photos') && opts.method === 'POST') {
        uploadCount += 1;
        if (uploadCount === 1) return firstUpload;
      }
      if (requestUrl.endsWith('/admin/projects/p-1') && opts.method === 'PUT') {
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } });
      }
      return originalFetch(url, opts);
    });
    renderWdoSheet({ onPendingPhotosChange });
    await queueReportPhoto('first-evidence.jpg');
    reportNoSigns();

    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    await waitFor(() => expect(uploadCount).toBe(1));
    const libraryInputs = document.querySelectorAll('input[type="file"]:not([capture])');
    const libraryInput = libraryInputs[libraryInputs.length - 1];
    fireEvent.change(libraryInput, {
      target: { files: [new File(['later'], 'later-evidence.jpg', { type: 'image/jpeg' })] },
    });
    await screen.findByText('later-evidence.jpg');

    finishFirstUpload({ ok: true, json: async () => ({}) });
    await screen.findByText('1 photo was added while this draft was saving. Save again to upload it.');
    expect(screen.queryByText('first-evidence.jpg')).toBeNull();
    expect(onPendingPhotosChange).toHaveBeenLastCalledWith(true);

    const retrySave = screen.getByRole('button', { name: 'Sign and send report' });
    await waitFor(() => expect(retrySave.disabled).toBe(false));
    await stopBeforeSending('Sign and send report');
    expect(uploadCount).toBe(2);
    await waitFor(() => expect(onPendingPhotosChange).toHaveBeenLastCalledWith(false));
  });

  it.each(['project POST', 'signer prefill GET'])('holds a late first photo at the %s boundary', async (boundary) => {
    const gate = deferred();
    const originalFetch = fetch.getMockImplementation();
    let waitingAtBoundary = false;
    fetch.mockImplementation((url, opts = {}) => {
      const u = String(url);
      const gatedPost = boundary === 'project POST' && /\/admin\/projects$/.test(u) && opts.method === 'POST';
      const gatedDetail = boundary === 'signer prefill GET' && u.endsWith('/admin/projects/p-1') && !opts.method;
      if (gatedPost || gatedDetail) {
        waitingAtBoundary = true;
        return gate.promise;
      }
      return originalFetch(url, opts);
    });
    renderWdoSheet();
    if (boundary === 'signer prefill GET') await queueReportPhoto('uploaded-first.jpg');
    await waitFor(() => expect(field('wdo_finding')).toBeTruthy());
    reportNoSigns();

    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    await waitFor(() => expect(waitingAtBoundary).toBe(true));
    await queueReportPhoto('late-first.jpg');
    gate.resolve({
      ok: true,
      json: async () => boundary === 'project POST'
        ? { project: { id: 'p-1', project_type: 'wdo_inspection' } }
        : { project: detailPayload },
    });

    await screen.findByText('1 photo was added while this draft was saving. Save again to upload it.');
    expect(screen.getByText('late-first.jpg')).toBeTruthy();
    expect(signatures()).toHaveLength(0);
  });

  it('does not send without a photo picked while the signature was saving', async () => {
    const gate = deferred();
    const originalFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts = {}) => {
      const signing = String(url).includes('/wdo-signature') && opts.method === 'POST';
      return signing ? gate.promise.then(() => originalFetch(url, opts)) : originalFetch(url, opts);
    });
    renderWdoSheet();
    await waitFor(() => expect(field('wdo_finding')).toBeTruthy());
    reportNoSigns();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    await waitFor(() => expect(signatures()).toHaveLength(1));
    await queueReportPhoto('late-signature.jpg');
    gate.resolve();

    await screen.findByText('1 photo was added while this draft was saving. Save again to upload it.');
    expect(screen.getByText('late-signature.jpg')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign and send report' }).disabled).toBe(false);
    const sends = fetch.mock.calls.filter(([url, opts]) => opts?.method === 'POST' && /send|complete|invoice/.test(String(url)));
    expect(sends).toHaveLength(0);
  });

  it('hands off a partially saved project before opening appointment details', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    const onViewDetails = vi.fn();
    fetch.mockImplementation((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/p-1/photos') && opts.method === 'POST') {
        return Promise.resolve({ ok: false, json: async () => ({ error: 'storage unavailable' }) });
      }
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } });
      }
      return jsonResponse({});
    });
    renderWdoSheet({ onCreated, onClose, onViewDetails });
    await queueReportPhoto('details-retry.jpg');
    reportNoSigns();

    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    await screen.findByText(/Project draft was saved, but some photos did not upload/);
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));

    expect(confirm).toHaveBeenCalledWith('1 queued photo will be discarded if you open appointment details before saving. Continue?');
    await waitFor(() => expect(onViewDetails).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends the invoice with the report, closes the service, and skips the legacy editor handoff', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    renderWdoSheet({ onCreated, onClose });
    await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
    reportNoSigns();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p-1', status: 'closed' }),
      expect.objectContaining({
        completed: true,
        invoice: expect.objectContaining({ id: 'inv-1' }),
      }),
    ));
    expect(onClose).toHaveBeenCalledTimes(1);

    const calls = fetch.mock.calls.filter(([url]) => String(url).includes('/admin/projects/p-1'));
    const realSend = calls.find(([url, opts]) => (
      String(url).includes('/send-with-invoice')
      && !JSON.parse(opts.body || '{}').dry_run
    ));
    expect(realSend).toBeTruthy();
    expect(calls.some(([url]) => String(url).includes('/admin/projects/p-1/close'))).toBe(true);
  });

  it('retries only closeout after the invoice was delivered — never sends a duplicate invoice', async () => {
    const baseFetch = fetch;
    let closeAttempts = 0;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/p-1/close')) {
        closeAttempts += 1;
        if (closeAttempts === 1) {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve({ error: 'Temporary closeout failure' }),
          });
        }
      }
      return baseFetch(url, opts);
    }));

    const onCreated = vi.fn();
    await saveIntoSignStep({ onCreated, onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Send invoice & report' }));

    await screen.findByText('Temporary closeout failure');
    fireEvent.click(screen.getByRole('button', { name: 'Finish service' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'closed' }),
      expect.objectContaining({ completed: true }),
    ));
    expect(closeAttempts).toBe(2);
    const invoiceCalls = fetch.mock.calls.filter(([url]) => String(url).includes('/send-with-invoice'));
    expect(invoiceCalls.filter(([, opts]) => !JSON.parse(opts.body).dry_run)).toHaveLength(1);
  });

  // GATE_WDO_REPORT_HOLD (owner 2026-11-28): the sign step offers the same "Invoice now, report
  // after payment" choice as the Reports page drawer, only when the server offers the hold.
  function stubHoldSend({ reportHeld = true, emailUncertain = false } = {}) {
    const baseFetch = fetch;
    let prepared = false;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.prepare_invoice) {
          prepared = true;
          return jsonResponse({ invoice: { id: 'inv-1' } });
        }
        if (body.dry_run) {
          return jsonResponse({
            invoice: prepared ? { id: 'inv-1', total: 175, billing_fingerprint: 'fp-1' } : { id: null, total: 175, created: true },
            email_routing: { recipient: 'jess@example.com' },
            report_hold_release: { recipient: 'jess@example.com', copies: [] },
          });
        }
        return jsonResponse({
          sent: true,
          report_held: reportHeld,
          channels: { email: emailUncertain ? { ok: false, uncertain: true } : { ok: true } },
          invoice: { id: 'inv-1', invoice_number: 'INV-2001' },
        });
      }
      return baseFetch(url, opts);
    }));
  }

  it('hides the hold choice when the server does not offer it', async () => {
    await saveIntoSignStep({ onCreated: vi.fn() });
    await screen.findByRole('button', { name: 'Send invoice & report' });
    expect(screen.queryByRole('button', { name: 'Invoice now, report after payment' })).toBeNull();
  });

  it('sends the invoice with the report held until paid, then closes the service', async () => {
    detailPayload.report_payment_hold_available = true;
    stubHoldSend();
    const onCreated = vi.fn();
    await saveIntoSignStep({ onCreated, onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'closed' }),
      expect.objectContaining({ completed: true, invoice: expect.objectContaining({ id: 'inv-1' }) }),
    ));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('hold the WDO report until it is paid'));
    const bodies = fetch.mock.calls
      .filter(([url]) => String(url).includes('/send-with-invoice'))
      .map(([, opts]) => JSON.parse(opts.body || '{}'));
    // Every leg carries the hold intent; the draft is prepared before the confirmed preview.
    expect(bodies.every((b) => b.hold_report_until_paid === true)).toBe(true);
    expect(bodies.some((b) => b.prepare_invoice)).toBe(true);
    const realSend = bodies.find((b) => !b.dry_run && !b.prepare_invoice);
    expect(realSend).toEqual({ invoice_id: 'inv-1', hold_report_until_paid: true, expected_billing_fingerprint: 'fp-1' });
  });

  it('stops before closeout when the server does not confirm the hold', async () => {
    detailPayload.report_payment_hold_available = true;
    stubHoldSend({ reportHeld: false });
    const onCreated = vi.fn();
    await saveIntoSignStep({ onCreated, onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));

    await screen.findByText(/hold was not confirmed/);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/admin/projects/p-1/close'))).toBe(false);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('stops before closeout on an unknown invoice email outcome and offers no second send', async () => {
    detailPayload.report_payment_hold_available = true;
    stubHoldSend({ emailUncertain: true });
    const onCreated = vi.fn();
    await saveIntoSignStep({ onCreated, onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));

    await screen.findByText(/invoice email outcome is unknown/);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/admin/projects/p-1/close'))).toBe(false);
    expect(onCreated).not.toHaveBeenCalled();
    // No button left that would email the invoice again, send the held report early, or retry a refused closeout.
    expect(screen.queryByRole('button', { name: 'Invoice now, report after payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send invoice & report' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Finish service' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeTruthy();
  });

  it('places Invoice now, report after payment before Send invoice & report when no saved card exists, and names billing copy + SMS in confirm', async () => {
    detailPayload.report_payment_hold_available = true;
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) {
          return jsonResponse({
            invoice: { id: 'inv-1', total: 175, billing_fingerprint: 'fp-1' },
            email_routing: { recipient: 'buyer@example.com', billing_copy: 'ap@example.com' },
            report_hold_release: { recipient: 'buyer@example.com', copies: ['agent@example.com'] },
          });
        }
        return jsonResponse({ sent: true, report_held: true, channels: { email: { ok: true } }, invoice: { id: 'inv-1' } });
      }
      return baseFetch(url, opts);
    }));
    await saveIntoSignStep({ onCreated: vi.fn(), onClose: vi.fn() });
    const holdBtn = await screen.findByRole('button', { name: 'Invoice now, report after payment' });
    const sendBtn = screen.getByRole('button', { name: 'Send invoice & report' });
    expect(holdBtn.compareDocumentPosition(sendBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(holdBtn);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    const prompt = confirm.mock.calls[0][0];
    expect(prompt).toMatch(/one email .* and one text/i);
    expect(prompt).toContain('Billing copy (same email): ap@example.com');
    expect(prompt).toContain('After payment the report goes to: buyer@example.com, agent@example.com');
  });

  it('shows why hold is unavailable when the server returns report_payment_hold_unavailable_reason', async () => {
    detailPayload.report_payment_hold_available = false;
    detailPayload.report_payment_hold_unavailable_reason = 'Billed to a third-party payer — report cannot be held.';
    await saveIntoSignStep({ onCreated: vi.fn() });
    expect(await screen.findByText('Billed to a third-party payer — report cannot be held.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Invoice now, report after payment' })).toBeNull();
  });

  it('stops retries on a mid-send transport drop (never risks double-sending while original request may still be in flight)', async () => {
    detailPayload.report_payment_hold_available = true;
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) {
          return jsonResponse({
            invoice: { id: 'inv-1', total: 175, billing_fingerprint: 'fp-1' },
            email_routing: { recipient: 'buyer@example.com' },
            report_hold_release: { recipient: 'buyer@example.com', copies: [] },
          });
        }
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return baseFetch(url, opts);
    }));
    const onCreated = vi.fn();
    await saveIntoSignStep({ onCreated, onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));

    expect(await screen.findByText(/Connection dropped while sending\. Open the report on the Forms page to verify status before retrying\. Tap Save for later\./i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Invoice now, report after payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send invoice & report' })).toBeNull();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('keeps send buttons retryable when the server returns a definite 4xx refusal before sending', async () => {
    detailPayload.report_payment_hold_available = true;
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) {
          return jsonResponse({
            invoice: { id: 'inv-1', total: 175, billing_fingerprint: 'fp-1' },
            email_routing: { recipient: 'buyer@example.com' },
            report_hold_release: { recipient: 'buyer@example.com', copies: [] },
          });
        }
        return Promise.resolve({
          ok: false,
          status: 409,
          json: () => Promise.resolve({ error: 'The invoice changed after preview — review again.' }),
        });
      }
      return baseFetch(url, opts);
    }));
    await saveIntoSignStep({ onCreated: vi.fn(), onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));

    expect(await screen.findByText(/The invoice changed after preview/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Invoice now, report after payment' })).toBeTruthy();
  });

  it('keeps send buttons retryable when the server returns HTTP 200 with sent: false (definite non-delivery)', async () => {
    detailPayload.report_payment_hold_available = true;
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) {
          return jsonResponse({
            invoice: { id: 'inv-1', total: 175, billing_fingerprint: 'fp-1' },
            email_routing: { recipient: 'buyer@example.com' },
            report_hold_release: { recipient: 'buyer@example.com', copies: [] },
          });
        }
        return jsonResponse({ sent: false, channels: { email: { ok: false, error: 'bounced' } } });
      }
      return baseFetch(url, opts);
    }));
    await saveIntoSignStep({ onCreated: vi.fn(), onClose: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));

    expect(await screen.findByText(/The invoice was not delivered\. Please retry\./i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Invoice now, report after payment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send invoice & report' })).toBeTruthy();
  });

  it('accepts immediate report delivery when account credit fully covers the invoice', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/p-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) return jsonResponse({ invoice: { id: 'inv-1', total: 250 } });
        return jsonResponse({ sent: true, invoice: { id: 'inv-1', invoice_number: 'INV-1001' } });
      }
      return baseFetch(url, opts);
    }));
    const onCreated = vi.fn();
    await saveIntoSignStep({ onCreated });
    fireEvent.click(await screen.findByRole('button', { name: 'Send invoice & report' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'closed' }),
      expect.objectContaining({ completed: true }),
    ));
  });

  it('sends a no-charge WDO report without creating or sending an invoice', async () => {
    const onCreated = vi.fn();
    renderWdoSheet({ defaultInspectionFee: 0, onCreated });
    await waitFor(() => expect(field('inspection_fee')?.value).toBe('0'));
    reportNoSigns();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'closed' }),
      expect.objectContaining({ completed: true }),
    ));
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/send-with-invoice'))).toHaveLength(0);
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/admin/projects/p-1/send'))).toHaveLength(1);
  });

  it('does NOT treat "0% discount $175" as a no-charge WDO report (B-25)', async () => {
    renderWdoSheet({ defaultInspectionFee: '' });
    await waitFor(() => expect(field('inspection_fee')).toBeTruthy());
    fireEvent.change(field('inspection_fee'), { target: { value: '0% discount $175' } });
    expect(field('inspection_fee').value).toBe('0% discount $175');
    reportNoSigns();
    await stopBeforeSending('Sign and send report');
    // Billable path offers "Send invoice & report", NOT the no-charge "Send report & finish service".
    expect(await screen.findByRole('button', { name: 'Send invoice & report' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send report & finish service' })).toBeNull();
  });

  it.each([
    ['no finding', () => {}, /Select an FDACS Section 2 finding/],
    ['no signature', () => { reportNoSigns(); pad.read.mockImplementation(() => { throw new Error('Please sign in the signature box.'); }); }, /Please sign/],
  ])('says what is missing and saves nothing with %s', async (_label, setup, message) => {
    renderWdoSheet();
    await waitFor(() => expect(field('wdo_finding')).toBeTruthy());
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(fetch.mock.calls.filter(([, opts]) => opts?.method)).toHaveLength(0);
  });

  it('locks the form from the tap, so nothing typed later can differ from what was signed', async () => {
    const gate = deferred();
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => (/\/admin\/projects$/.test(String(url)) && opts.method === 'POST'
      ? gate.promise : baseFetch(url, opts))));
    renderWdoSheet({ allowInvoiceCompletion: false });
    await waitFor(() => expect(field('wdo_finding')).toBeTruthy());
    reportNoSigns();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    await waitFor(() => expect(field('wdo_finding').querySelector('button').matches(':disabled')).toBe(true));
    gate.resolve(await jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } }));
    await screen.findByText(/report was delivered/);
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/send'))).toHaveLength(1);
  });

  it('a refused signature sends nothing and leaves the form open', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts) => (String(url).endsWith('/wdo-signature')
      ? Promise.resolve({ ok: false, json: async () => ({ error: 'Inspector’s FDACS license expired' }) })
      : baseFetch(url, opts))));
    renderWdoSheet({ allowInvoiceCompletion: false });
    await waitFor(() => expect(field('wdo_finding')).toBeTruthy());
    reportNoSigns();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    expect(await screen.findByText('Inspector’s FDACS license expired')).toBeTruthy();
    expect(field('wdo_finding').querySelector('button').matches(':disabled')).toBe(false);
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/send'))).toBe(false);
  });

  it('an edit after signing clears the signature and needs a new one', async () => {
    await saveIntoSignStep();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(pad.clear).toHaveBeenCalledTimes(1);
    expect(field('inspection_fee').matches(':disabled')).toBe(false);
    await stopBeforeSending('Sign and send report');
    expect(signatures()).toHaveLength(2);
  });

  it('starts the signature box with the person signed in', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts) => (String(url).endsWith('/admin/projects/applicators')
      ? jsonResponse({ applicators: [{ id: 't-1', name: 'Adam Benetti', fdacsId: 'JE362022' }], defaultTechnicianId: null, sessionTechnicianId: 't-1' })
      : baseFetch(url, opts))));
    renderWdoSheet();
    await waitFor(() => expect(screen.getByTestId('sign-pad').dataset).toMatchObject({ signer: 'Adam Benetti', idcard: 'JE362022' }));
  });

  describe('a report saved for later', () => {
    const saved = {
      id: 'p-1', project_type: 'wdo_inspection', status: 'draft', project_date: '2026-07-15T00:00:00.000Z',
      findings: { wdo_finding: 'No visible signs of WDO observed', inspection_scope: 'Garage and attic', inspection_fee: '210' },
    };

    it('opens filled in on the same form and is updated, never saved twice', async () => {
      detailPayload = saved;
      const onCreated = vi.fn();
      const onClose = vi.fn();
      renderWdoSheet({ resumeProjectId: 'p-1', onCreated, onClose });
      await waitFor(() => expect(field('inspection_scope')?.value).toBe('Garage and attic'));
      expect(field('inspection_fee').value).toBe('210');
      expect(dateInput().value).toBe('2026-07-15');
      fireEvent.click(screen.getByRole('button', { name: 'Save for later' }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      const writes = fetch.mock.calls.filter(([, opts]) => opts?.method).map(([url, opts]) => `${opts.method} ${String(url).replace(/^.*(?=\/admin)/, '')}`);
      expect(writes).toEqual(['PUT /admin/projects/p-1']);
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }), { savedForLater: true });
    });

    it('says when it did not load, saves nothing over it, and loads on Retry', async () => {
      const baseFetch = fetch;
      let fail = true;
      detailPayload = saved;
      vi.stubGlobal('fetch', vi.fn((url, opts) => (fail && String(url).endsWith('/admin/projects/p-1')
        ? Promise.resolve({ ok: false, json: async () => ({}) }) : baseFetch(url, opts))));
      renderWdoSheet({ resumeProjectId: 'p-1' });
      await screen.findByText('Could not load the saved report.');
      expect(screen.getByRole('button', { name: 'Save for later' }).disabled).toBe(true);
      expect(field('wdo_finding')).toBeNull();
      fail = false;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(field('inspection_scope')?.value).toBe('Garage and attic'));
    });

    it.each([{ status: 'sent' }, { sent_at: '2026-07-16' }, { report_hold_status: 'held' }, { delivery_status: 'sending' }])(
      'goes to the report editor once anything went out (%o)', async (change) => {
        detailPayload = { ...saved, ...change };
        const onCreated = vi.fn();
        renderWdoSheet({ resumeProjectId: 'p-1', onCreated });
        // No outcome: the page behind opens the report editor.
        await waitFor(() => expect(onCreated.mock.calls).toEqual([[detailPayload]]));
        expect(field('wdo_finding')).toBeNull();
      },
    );
  });

  it('closing from the sign step still reports the created project', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await saveIntoSignStep({ onCreated, onClose });

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }), { savedForLater: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a scrim click on the sign step exits through the finisher (onCreated fires)', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await saveIntoSignStep({ onCreated, onClose });

    // The overlay only closes on a DIRECT scrim click (target === currentTarget).
    fireEvent.click(scrim());

    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }), { savedForLater: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('CreateProjectModal pre-treatment invoice-first completion', () => {
  function renderCertificateSheet(overrides = {}) {
    return render(
      <CreateProjectModal
        theme="light"
        presentation="sheet"
        defaultCustomerId="9"
        defaultCustomerLabel="Mike Padil"
        defaultScheduledServiceId="55"
        defaultProjectDate="2026-07-16"
        defaultProjectType="pre_treatment_termite_certificate"
        allowedProjectTypes={['pre_treatment_termite_certificate']}
        allowInvoiceCompletion
        onClose={() => {}}
        onCreated={() => {}}
        {...overrides}
      />,
    );
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (u.includes('/admin/customers/9/cards')) return jsonResponse({ cards: [] });
      if (u.includes('/admin/projects/scheduled-service/55/application-prefill')) {
        return jsonResponse({
          applications: [
            {
              _scheduled_service_label: 'Termite Pretreatment Service',
              treatment_method: 'Soil barrier (chemical)',
              product_name: 'Termidor SC',
              epa_registration: '7969-210',
              active_ingredient: 'fipronil',
            },
            {
              _scheduled_service_label: 'Termite Pretreatment Service',
              treatment_method: 'Wood treatment (borate)',
              product_name: 'Bora-Care',
              epa_registration: '64405-1',
              active_ingredient: 'disodium octaborate tetrahydrate',
            },
          ],
        });
      }
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate' } });
      }
      if (u.includes('/admin/projects/cert-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.dry_run) return jsonResponse({ invoice: { id: 'inv-cert', total: 425 } });
        return jsonResponse({
          sent: true,
          invoice: { id: 'inv-cert', invoice_number: 'INV-2001', total: 425 },
        });
      }
      if (u.includes('/admin/projects/cert-1/close')) {
        return jsonResponse({
          project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate', status: 'closed' },
        });
      }
      if (u.endsWith('/admin/projects/cert-1')) {
        return jsonResponse({
          project: {},
          closeoutPreview: { billing: { required: true, resolved: false, reason: 'invoice_required' } },
        });
      }
      return jsonResponse({});
    }));
  });

  it('halves the auto-filled gallons when the tech types the Crosscheck Plus chart dilution (0.12%)', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/scheduled-service/55/application-prefill')) {
        const crosscheck = {
          _scheduled_service_label: 'Termite Pretreatment Service',
          treatment_method: 'Soil barrier (chemical)',
          product_name: 'LESCO Crosscheck Plus',
        };
        return jsonResponse({ applications: [crosscheck, { ...crosscheck }] });
      }
      return baseFetch(url, opts);
    }));
    renderCertificateSheet();
    await screen.findAllByDisplayValue('LESCO Crosscheck Plus');

    // The primary application (the form's sync effect) and an additional row (the repeater) follow the same label chart.
    const base = 'create-project-pre_treatment_termite_certificate';
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    fireEvent.change(document.getElementById(`${base}-foundation_type`), { target: { value: '' } });
    for (const prefix of [base, `${base}-additional_applications-0`]) {
      const input = (key) => document.getElementById(`${prefix}-${key}`);
      fireEvent.change(input('linear_feet'), { target: { value: '200' } });
      fireEvent.change(input('trench_depth_ft'), { target: { value: '1' } });
      expect(input('gallons_applied').value).toBe('');
      fireEvent.change(input('foundation_type'), { target: { value: 'Slab-on-grade' } });
      await waitFor(() => expect(input('gallons_applied').value).toBe('80'));
      expect(input('concentration_pct').value).toBe('0.060');

      fireEvent.change(input('concentration_pct'), { target: { value: '0.12' } });
      await waitFor(() => expect(input('gallons_applied').value).toBe('40'));
      expect(input('concentration_pct').value).toBe('0.12');

      fireEvent.change(input('concentration_pct'), { target: { value: '' } });
      await waitFor(() => expect(input('gallons_applied').value).toBe('80'));
      expect(input('concentration_pct').value).toBe('0.060');

      // A hand-typed gallons figure survives a dilution change.
      fireEvent.change(input('gallons_applied'), { target: { value: '75' } });
      fireEvent.change(input('concentration_pct'), { target: { value: '0.12' } });
      await waitFor(() => expect(input('concentration_pct').value).toBe('0.12'));
      expect(input('gallons_applied').value).toBe('75');
    }
  });

  it('prefills square_footage from /application-prefill and displays concentrate fl oz note', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/projects/scheduled-service/55/application-prefill')) {
        return jsonResponse({
          squareFootage: 2400,
          applications: [{
            _scheduled_service_label: 'Slab Pre-Treat',
            treatment_method: 'Soil barrier (chemical)',
            product_name: 'Taurus SC',
          }],
        });
      }
      return baseFetch(url, opts);
    }));
    try {
      renderCertificateSheet();
      const input = (key) => document.getElementById(`create-project-pre_treatment_termite_certificate-${key}`);
      await waitFor(() => expect(input('square_footage')?.value).toBe('2400'));
      await waitFor(() => expect(input('gallons_applied')?.value).toBe('240'));
      expect(input('concentration_pct')?.value).toBe('0.060');
      expect(screen.getByText(/~192 fl oz concentrate at 0\.8 fl oz\/gal/)).toBeTruthy();
    } finally {
      vi.stubGlobal('fetch', baseFetch);
    }
  });

  it('loads planned service products into the primary and additional application rows', async () => {
    renderCertificateSheet();

    expect(await screen.findByDisplayValue('Termidor SC')).toBeTruthy();
    expect(screen.getByDisplayValue('Bora-Care')).toBeTruthy();
    expect(screen.getByText(/Scheduled · Termite Pretreatment Service/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Add another product' })).toBeTruthy();
  });

  function openCertificate({ prefill, customer = {}, projects = {} } = {}) {
    const baseFetch = fetch;
    const saved = [];
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/application-prefill')) return jsonResponse(prefill || {
        squareFootage: 2400,
        warrantyType: 'Builder 1-year, renewable yearly to year 5',
        applications: [{ treatment_method: 'Soil barrier (chemical)', product_name: 'Termidor SC', epa_registration: '7969-210', active_ingredient: 'fipronil' }],
      });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: { ...customerPayload, ...customer }, estimates: [] });
      if (/\/admin\/projects(\/cert-1)?$/.test(u) && opts.method) saved.push(JSON.parse(opts.body).findings);
      return baseFetch(url, opts);
    }));
    renderCertificateSheet(projects);
    return { saved, input: (key) => document.getElementById(`create-project-pre_treatment_termite_certificate-${key}`) };
  }

  it('opens filled in from the estimate, and asks only what this job needs', async () => {
    const { input } = openCertificate({ projects: { defaultProjectDate: etDateString() } });
    await waitFor(() => expect(input('gallons_applied')?.value).toBe('240'));
    expect(screen.getByText('EPA 7969-210 · fipronil · 0.060%')).toBeTruthy();
    expect(input('warranty_type').value).toBe('Builder 1-year, renewable yearly to year 5');
    await waitFor(() => expect(input('renewal_due').value).toBe(warrantyRenewalDate(etDateString(), 'Builder 1-year')));
    expect(input('treatment_time').value).toMatch(/^\d{2}:\d{2}$/);
    expect(screen.getByText('Subterranean termites')).toBeTruthy();
    for (const key of ['epa_registration', 'treatment_method', 'linear_feet', 'foundation_type', 'framing_inspection_date', 'final_exterior_date']) {
      expect(input(key)).toBeNull();
    }
    // The applicator's own statement is never ticked for them.
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });

  it('leaves the time blank for another day, and the renewal date for a builder’s lot', async () => {
    const { input } = openCertificate({ customer: { company_name: 'Sample Homes LLC' }, projects: { defaultProjectDate: '2026-01-05' } });
    await waitFor(() => expect(input('builder_contractor')?.value).toBe('Sample Homes LLC'));
    await waitFor(() => expect(input('warranty_type').value).toBe('Builder 1-year, renewable yearly to year 5'));
    expect(input('treatment_time').value).toBe('');
    expect(input('renewal_due').value).toBe('');
  });

  it('adds the trench to the gallons, asks for its feet before sending, and clears it on No', async () => {
    const { input, saved } = openCertificate();
    await waitFor(() => expect(input('gallons_applied')?.value).toBe('240'));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    // Worked out from the slab's size, with other sizes one tap away.
    await waitFor(() => expect(input('gallons_applied').value).toBe('326'));
    expect(screen.getByRole('button', { name: '215', pressed: true })).toBeTruthy();
    fireEvent.change(input('square_footage'), { target: { value: '1500' } });
    await waitFor(() => expect(input('linear_feet').value).toBe(String(slabFeet('1500').feet)));
    fireEvent.change(input('square_footage'), { target: { value: '2400' } });
    await waitFor(() => expect(input('linear_feet').value).toBe('215'));
    fireEvent.click(screen.getByRole('button', { name: '300' }));
    await waitFor(() => expect(input('gallons_applied').value).toBe('360'));
    fireEvent.change(input('linear_feet'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and send certificate' }));
    expect(await screen.findByText(/Enter the feet around the slab/)).toBeTruthy();
    expect(saved).toEqual([]);
    fireEvent.change(input('linear_feet'), { target: { value: '215' } });
    await waitFor(() => expect(input('gallons_applied').value).toBe('326'));
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(input('gallons_applied').value).toBe('240'));
    expect(input('linear_feet')).toBeNull();
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Save and send certificate' }));
    await waitFor(() => expect(saved.length).toBe(1));
    expect(saved[0]).toMatchObject({ linear_feet: '', trench_depth_ft: '', gallons_applied: '240', applicator_attestation: expect.stringContaining('I am the licensed Florida applicator') });
  });

  it('previews the sticker and certificate from the boxes, without saving', async () => {
    const { saved } = openCertificate({ projects: { defaultProjectDate: '2026-12-24' } });
    await waitFor(() => expect(screen.getByText('EPA 7969-210 · fipronil · 0.060%')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Preview sticker and certificate' }));
    const preview = await screen.findByRole('dialog', { name: 'Sticker and certificate' });
    const sticker = within(preview).getByTestId('termite-notice-sticker');
    for (const text of ['12/24/2026', '12/24/2027', 'Termidor SC / fipronil', '2,400 sq ft', '240 gal']) expect(sticker.textContent).toContain(text);
    expect(within(preview).getByText('WV-002')).toBeTruthy();
    // Not signed until the applicator ticks the statement.
    expect(within(preview).queryByText(/Signed electronically/i)).toBeNull();
    fireEvent.click(within(preview).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Sticker and certificate' })).toBeNull();
    expect(saved).toEqual([]);
  });

  it.each([
    ['typed', (input) => { fireEvent.change(input('linear_feet'), { target: { value: '21' } }); fireEvent.change(input('linear_feet'), { target: { value: '215' } }); }],
    ['picked', () => fireEvent.click(screen.getByRole('button', { name: '215' }))],
  ])('keeps feet somebody %s, even when they match the guess', async (_how, enter) => {
    const { input } = openCertificate();
    await waitFor(() => expect(input('gallons_applied')?.value).toBe('240'));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(input('linear_feet').value).toBe('215'));
    enter(input);
    fireEvent.change(input('square_footage'), { target: { value: '1500' } });
    await waitFor(() => expect(input('gallons_applied').value).toBe('236'));
    expect(input('linear_feet').value).toBe('215');
  });

  it('changes the method with the product, and asks the Bora-Care questions only for Bora-Care', async () => {
    const { input } = openCertificate();
    await waitFor(() => expect(input('product_name')?.value).toBe('Termidor SC'));
    fireEvent.change(input('product_name'), { target: { value: 'Bora-Care' } });
    await waitFor(() => expect(input('framing_inspection_date')).toBeTruthy());
    expect(input('treatment_method')).toBeNull();
    expect(input('gallons_applied')).toBeNull();
    fireEvent.change(input('product_name'), { target: { value: 'Something new' } });
    await waitFor(() => expect(input('treatment_method')).toBeTruthy());
    expect(input('epa_registration')).toBeTruthy();
    // Clearing the answer keeps the question: the certificate cannot be sent without it.
    fireEvent.change(input('treatment_method'), { target: { value: '' } });
    expect(input('treatment_method')).toBeTruthy();
  });

  it('records a final exterior treatment when it is asked for', async () => {
    const { input } = openCertificate();
    await waitFor(() => expect(input('product_name')?.value).toBe('Termidor SC'));
    fireEvent.click(screen.getByRole('button', { name: 'Add a final exterior treatment' }));
    fireEvent.change(input('final_exterior_date'), { target: { value: '2026-12-20' } });
    expect(input('final_exterior_date').value).toBe('2026-12-20');
    expect(input('final_exterior_applicator_name')).toBeTruthy();
  });

  it('uses the saved applicator attestation, sends the invoice with the certificate, and closes the service', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    renderCertificateSheet({ onCreated, onClose });

    await screen.findByText('Treatment address');
    fireEvent.click(screen.getByRole('button', { name: 'Save and send certificate' }));

    expect(screen.queryByTestId('sign-pad')).toBeNull();

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cert-1', status: 'closed' }),
      expect.objectContaining({
        completed: true,
        invoice: expect.objectContaining({ id: 'inv-cert' }),
      }),
    ));
    expect(onClose).toHaveBeenCalledTimes(1);
    const sendCalls = fetch.mock.calls.filter(([url]) => String(url).includes('/send-with-invoice'));
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls.every(([, opts]) => JSON.parse(opts.body).hold_report_until_paid === undefined)).toBe(true);
  });

  it('delivers a prepaid certificate and closes without sending another invoice', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/admin/projects/cert-1')) {
        return jsonResponse({
          project: {},
          closeoutPreview: { billing: { required: true, resolved: true, reason: 'prepaid_covered' } },
        });
      }
      if (u.endsWith('/admin/projects/cert-1/send')) return jsonResponse({ sent: true });
      return baseFetch(url, opts);
    }));
    const onCreated = vi.fn();
    renderCertificateSheet({ onCreated });
    fireEvent.click(await screen.findByRole('button', { name: 'Save and send certificate' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'closed' }),
      expect.objectContaining({ completed: true }),
    ));
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/send-with-invoice'))).toHaveLength(0);
  });

  it('treats an already-paid completion invoice as report-only — no second collection', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/admin/projects/cert-1')) {
        return jsonResponse({
          project: {},
          closeoutPreview: {
            billing: {
              required: true, resolved: true, reason: 'invoice_exists', invoiceStatus: 'paid',
            },
          },
        });
      }
      if (u.endsWith('/admin/projects/cert-1/send')) return jsonResponse({ sent: true });
      return baseFetch(url, opts);
    }));
    const onCreated = vi.fn();
    renderCertificateSheet({ onCreated });
    fireEvent.click(await screen.findByRole('button', { name: 'Save and send certificate' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'closed' }),
      expect.objectContaining({ completed: true }),
    ));
    expect(screen.queryByRole('button', { name: 'Send invoice & certificate' })).toBeNull();
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/send-with-invoice'))).toHaveLength(0);
  });

  it('keeps the invoice-first path when the existing invoice is still unpaid', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/admin/projects/cert-1')) {
        return jsonResponse({
          project: {},
          closeoutPreview: {
            billing: {
              required: true, resolved: true, reason: 'invoice_exists', invoiceStatus: 'sent',
            },
          },
        });
      }
      return baseFetch(url, opts);
    }));
    renderCertificateSheet();
    await screen.findByRole('button', { name: 'Save and send certificate' });
    await stopBeforeSending('Save and send certificate');

    expect(await screen.findByRole('button', { name: 'Send invoice & certificate' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send certificate & finish service' })).toBeNull();
  });

  it('does not treat a saved bank account alias as a chargeable card', async () => {
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (String(url).includes('/admin/customers/9/cards')) {
        return jsonResponse({ cards: [{ id: 'pm-bank', method_type: 'us_bank_account', last_four: '6789' }] });
      }
      return baseFetch(url, opts);
    }));
    renderCertificateSheet();
    await screen.findByRole('button', { name: 'Save and send certificate' });
    await stopBeforeSending('Save and send certificate');

    expect(await screen.findByRole('button', { name: 'Send invoice & certificate' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Charge .*6789/ })).toBeNull();
  });

  it('offers a saved-card path that charges once, delivers the certificate, and closes', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (u.includes('/admin/customers/9/cards')) {
        return jsonResponse({ cards: [{ id: 'pm-card', method_type: 'card', brand: 'visa', last_four: '4242' }] });
      }
      if (u.includes('/admin/projects/scheduled-service/55/application-prefill')) return jsonResponse({ applications: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate' } });
      }
      if (u.includes('/admin/projects/cert-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.prepare_invoice) {
          return jsonResponse({ prepared: true, invoice: { id: 'inv-card', total: 425, payer_billed: false } });
        }
      }
      if (u.includes('/admin/invoices/inv-card/charge-card-quote')) {
        return jsonResponse({ quote: { base: 425, surcharge: 12.33, total: 437.33, rateBps: 290, funding: 'credit' } });
      }
      if (u.endsWith('/admin/invoices/inv-card/charge-card')) return jsonResponse({ ok: true });
      if (u.endsWith('/admin/projects/cert-1/send')) return jsonResponse({ sent: true });
      if (u.includes('/admin/projects/cert-1/close')) {
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate', status: 'closed' } });
      }
      return jsonResponse({});
    }));

    renderCertificateSheet({ onCreated, onClose });
    await screen.findByRole('button', { name: 'Save and send certificate' });
    fireEvent.click(screen.getByRole('button', { name: 'Save and send certificate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Charge Visa •••• 4242 & finish service' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cert-1', status: 'closed' }),
      expect.objectContaining({ completed: true, invoice: expect.objectContaining({ id: 'inv-card' }) }),
    ));
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/charge-card'))).toHaveLength(1);
    const chargeBody = JSON.parse(fetch.mock.calls.find(([url]) => String(url).endsWith('/charge-card'))[1].body);
    expect(chargeBody.expectedTotal).toBe(437.33);
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/admin/projects/cert-1/send'))).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an active dispute hold', () => jsonResponse({ holds: [{ id: 'hold-1', stops_charges: true, reason: 'dispute: synthetic' }] }), /BILLING HOLD: this customer disputed a bill/],
    ['a failed hold lookup', () => Promise.reject(new TypeError('network down')), /Couldn't check for a billing hold. Reload before charging/],
  ])('the saved-card confirm names the billing hold (%s) before charging', async (_label, holdsReply, expected) => {
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (u.includes('/admin/customers/9/cards')) {
        return jsonResponse({ cards: [{ id: 'pm-card', method_type: 'card', brand: 'visa', last_four: '4242' }] });
      }
      if (u.includes('/admin/customers/9/collection-holds')) return holdsReply();
      if (u.includes('/admin/projects/scheduled-service/55/application-prefill')) return jsonResponse({ applications: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate' } });
      }
      if (u.includes('/admin/projects/cert-1/send-with-invoice')) {
        return jsonResponse({ prepared: true, invoice: { id: 'inv-card', total: 425, payer_billed: false } });
      }
      if (u.includes('/admin/invoices/inv-card/charge-card-quote')) {
        return jsonResponse({ quote: { base: 425, surcharge: 0, total: 425 } });
      }
      return jsonResponse({});
    }));

    renderCertificateSheet({ onCreated: vi.fn(), onClose: vi.fn() });
    await screen.findByRole('button', { name: 'Save and send certificate' });
    fireEvent.click(screen.getByRole('button', { name: 'Save and send certificate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Charge Visa •••• 4242 & finish service' }));

    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    expect(confirmSpy.mock.calls[0][0]).toMatch(expected);
    // the operator declined: nothing was charged
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/charge-card'))).toBe(false);
  });

  it('does not offer an expired saved card as a completion payment method', async () => {
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (u.includes('/admin/customers/9/cards')) {
        return jsonResponse({
          cards: [{
            id: 'pm-expired', method_type: 'card', brand: 'visa', last_four: '1111', exp_month: 1, exp_year: 2020,
          }],
        });
      }
      if (u.includes('/admin/projects/scheduled-service/55/application-prefill')) return jsonResponse({ applications: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate' } });
      }
      if (u.endsWith('/admin/projects/cert-1')) {
        return jsonResponse({ project: {} });
      }
      return jsonResponse({});
    }));

    renderCertificateSheet();
    await screen.findByRole('button', { name: 'Save and send certificate' });
    await stopBeforeSending('Save and send certificate');

    expect(await screen.findByRole('button', { name: 'Send invoice & certificate' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Charge .*1111/ })).toBeNull();
  });

  it('retries closeout after payment without charging or delivering twice', async () => {
    const onCreated = vi.fn();
    let closeAttempts = 0;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (u.includes('/admin/customers/9/cards')) {
        return jsonResponse({ cards: [{ id: 'pm-card', method_type: 'card', brand: 'visa', last_four: '4242' }] });
      }
      if (u.includes('/admin/projects/scheduled-service/55/application-prefill')) return jsonResponse({ applications: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate' } });
      }
      if (u.includes('/admin/projects/cert-1/send-with-invoice')) {
        const body = JSON.parse(opts.body || '{}');
        if (body.prepare_invoice) {
          return jsonResponse({ prepared: true, invoice: { id: 'inv-card', total: 425, payer_billed: false } });
        }
      }
      if (u.includes('/admin/invoices/inv-card/charge-card-quote')) {
        return jsonResponse({ quote: { base: 425, surcharge: 12.33, total: 437.33, rateBps: 290, funding: 'credit' } });
      }
      if (u.endsWith('/admin/invoices/inv-card/charge-card')) return jsonResponse({ ok: true });
      if (u.endsWith('/admin/projects/cert-1/send')) return jsonResponse({ sent: true });
      if (u.includes('/admin/projects/cert-1/close')) {
        closeAttempts += 1;
        if (closeAttempts === 1) {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve({ error: 'Temporary closeout failure' }),
          });
        }
        return jsonResponse({ project: { id: 'cert-1', project_type: 'pre_treatment_termite_certificate', status: 'closed' } });
      }
      return jsonResponse({});
    }));

    renderCertificateSheet({ onCreated });
    fireEvent.click(await screen.findByRole('button', { name: 'Save and send certificate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Charge Visa •••• 4242 & finish service' }));

    expect(await screen.findByText('Temporary closeout failure')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Finish service' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/charge-card'))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/admin/projects/cert-1/send'))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/admin/projects/cert-1/close'))).toHaveLength(2);
  });

  it('respects explicit $0 add-on estimatedPrice when seeding WDO fee from visit', () => {
    expect(wdoFeeSeedFromVisit({
      primaryLinePrice: 175,
      estimatedPrice: 175,
      serviceAddons: [{ estimatedPrice: 0, basePrice: 80 }],
    })).toBe(175);
  });

  it('hides Section 4 treatment fields unless treated_at_inspection is Yes and reveals spot location only for Spot treatment', async () => {
    renderWdoSheet();
    await waitFor(() => expect(field('treated_at_inspection')).toBeTruthy());
    expect(field('pesticide_used')).toBeNull();
    expect(field('treatment_method')).toBeNull();
    expect(field('spot_treatment_location')).toBeNull();

    answer('treated_at_inspection', 'Yes');
    expect(field('pesticide_used')).toBeTruthy();
    expect(field('treatment_method')).toBeTruthy();
    expect(field('spot_treatment_location')).toBeNull();

    fireEvent.change(field('treatment_method'), { target: { value: 'Spot treatment' } });
    expect(field('spot_treatment_location')).toBeTruthy();
  });

  it('blocks saving a contradictory Section 2 finding before POSTing', async () => {
    renderWdoSheet();
    await waitFor(() => expect(field('wdo_finding')).toBeTruthy());
    expect(field('live_wdo')).toBeNull();
    answer('wdo_finding', 'Visible evidence');
    fireEvent.change(field('live_wdo'), { target: { value: 'Live swarmers in garage' } });
    // The text stays in view after the answer changes, so it can be cleared.
    answer('wdo_finding', 'None visible');
    expect(field('live_wdo').value).toBe('Live swarmers in garage');
    fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
    expect(await screen.findByText(/Section 2 contradiction/i)).toBeTruthy();
    expect(fetch.mock.calls.filter(([url, opts]) => /\/admin\/projects$/.test(String(url)) && opts?.method === 'POST')).toHaveLength(0);
  });

  it('saves the lookup results with the report, then opens the filled form, and stays on the form', async () => {
    let postedBody = null;
    const openSpy = vi.fn(() => ({ location: '', close: vi.fn() }));
    const createUrlSpy = vi.fn(() => 'blob:fdacs-preview');
    const revokeSpy = vi.fn();
    vi.stubGlobal('open', openSpy);
    vi.stubGlobal('URL', { ...URL, createObjectURL: createUrlSpy, revokeObjectURL: revokeSpy });
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.includes('/admin/projects/types')) return jsonResponse({ types: PROJECT_TYPES });
      if (u.includes('/estimates-summary')) return jsonResponse({ customer: customerPayload, estimates: [] });
      if (/\/admin\/projects$/.test(u) && opts.method === 'POST') {
        postedBody = JSON.parse(opts.body || '{}');
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } });
      }
      if (/\/admin\/projects\/p-1$/.test(u) && (!opts.method || opts.method === 'GET')) {
        return jsonResponse({
          project: {
            id: 'p-1',
            project_type: 'wdo_inspection',
            wdo_applicator: { name: 'Sam Rivera', idCardNo: '', licenseExpired: true, licenseExpiry: '2021-06-30' },
          },
        });
      }
      if (u.includes('/admin/projects/p-1/fdacs-pdf')) {
        return Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(['%PDF-1.4'], { type: 'application/pdf' })) });
      }
      if (/\/admin\/projects\/p-1$/.test(u) && opts.method === 'PUT') {
        return jsonResponse({ project: { id: 'p-1', project_type: 'wdo_inspection' } });
      }
      return jsonResponse({});
    }));

    renderWdoSheet();
    await waitFor(() => expect(screen.getByText('mock-load-profile')).toBeTruthy());
    fireEvent.click(screen.getByText('mock-load-profile'));
    fireEvent.click(screen.getByText('mock-load-history'));
    fireEvent.click(screen.getByRole('button', { name: 'Preview form' }));
    await waitFor(() => expect(createUrlSpy).toHaveBeenCalled());
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(postedBody.property_profile).toEqual({ foundationType: 'Slab', yearBuilt: 2015 });
    expect(postedBody.wdo_history).toEqual({ previousTreatment: 'no', permits: [] });
    expect(signatures()).toHaveLength(0);
    expect(field('wdo_finding').querySelector('button').matches(':disabled')).toBe(false);
    expect(screen.getByTestId('wdo-intel-mock').getAttribute('data-project-id')).toBe('p-1');
  });
});
