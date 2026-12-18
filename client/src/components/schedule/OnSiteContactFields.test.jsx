// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import OnSiteContactFields, {
  onSiteContactPayload,
  savedServiceContactsOf,
} from './OnSiteContactFields';

afterEach(cleanup);

function Harness({ initial = { name: '', phone: '', role: '' }, savedContacts = [] }) {
  const [val, setVal] = useState(initial);
  return (
    <div>
      <OnSiteContactFields value={val} onChange={setVal} savedContacts={savedContacts} idPrefix="test-onsite" />
      <pre data-testid="payload">{JSON.stringify(onSiteContactPayload(val))}</pre>
    </div>
  );
}

describe('OnSiteContactFields', () => {
  it('starts collapsed when empty, expands on click, and copies saved service contacts once without mutating them', () => {
    const customer = {
      service_contact_name: 'Chris Carter',
      service_contact_phone: '(941) 555-8391',
      service_contact_role: 'listing_agent',
      serviceContact2Name: 'Jamie Lee',
      serviceContact2Phone: '(941) 555-2211',
      serviceContact2Role: 'tenant',
    };
    const saved = savedServiceContactsOf(customer);
    expect(saved).toHaveLength(2);

    render(<Harness savedContacts={saved} />);
    expect(screen.queryByTestId('test-onsite-section')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /\+ Add on-site contact/i }));

    expect(screen.getByTestId('test-onsite-section')).toBeInTheDocument();
    expect(screen.getByText(/Single visit only\. Saving never texts this person\./i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chris Carter' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Chris Carter');
    expect(screen.getByLabelText('Phone')).toHaveValue('(941) 555-8391');
    expect(screen.getByLabelText('Role')).toHaveValue('listing_agent');
    expect(JSON.parse(screen.getByTestId('payload').textContent)).toEqual({
      name: 'Chris Carter',
      phone: '(941) 555-8391',
      role: 'listing_agent',
    });

    // Clearing collapses and nulls payload
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByTestId('test-onsite-section')).not.toBeInTheDocument();
    expect(JSON.parse(screen.getByTestId('payload').textContent)).toBeNull();
  });

  it('shows a partial-input warning when only name or only phone is entered', () => {
    render(<Harness initial={{ name: 'Chris Carter', phone: '', role: '' }} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Enter both name and phone/i);
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '9415558391' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('hides the auto-text checkbox while the gate is off and includes autoText when enabled and checked', () => {
    function GateHarness({ enabled }) {
      const [val, setVal] = useState({ name: 'Chris Carter', phone: '(941) 555-8391', role: 'listing_agent', autoText: false });
      return (
        <div>
          <OnSiteContactFields value={val} onChange={setVal} autoTextsEnabled={enabled} idPrefix="gate-onsite" />
          <pre data-testid="gate-payload">{JSON.stringify(onSiteContactPayload(val))}</pre>
        </div>
      );
    }

    const { rerender } = render(<GateHarness enabled={false} />);
    expect(screen.queryByTestId('gate-onsite-auto-text-toggle')).not.toBeInTheDocument();
    expect(JSON.parse(screen.getByTestId('gate-payload').textContent)).toEqual({
      name: 'Chris Carter', phone: '(941) 555-8391', role: 'listing_agent',
    });

    rerender(<GateHarness enabled />);
    const checkbox = screen.getByRole('checkbox');
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(JSON.parse(screen.getByTestId('gate-payload').textContent)).toEqual({
      name: 'Chris Carter', phone: '(941) 555-8391', role: 'listing_agent', autoText: true,
    });

    // Changing the phone number resets autoText so consent cannot silently transfer to another person
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '(941) 555-2211' } });
    expect(checkbox).not.toBeChecked();
    expect(JSON.parse(screen.getByTestId('gate-payload').textContent)).toEqual({
      name: 'Chris Carter', phone: '(941) 555-2211', role: 'listing_agent',
    });
  });

  it('resets autoText when picking a different saved contact with a different phone number', () => {
    const saved = [
      { label: 'Jamie Lee', name: 'Jamie Lee', phone: '(941) 555-2211', role: 'tenant' },
    ];
    function SavedSwitchHarness() {
      const [val, setVal] = useState({ name: 'Chris Carter', phone: '(941) 555-8391', role: 'listing_agent', autoText: true });
      return <OnSiteContactFields value={val} onChange={setVal} savedContacts={saved} autoTextsEnabled idPrefix="switch-onsite" />;
    }
    render(<SavedSwitchHarness />);
    expect(screen.getByRole('checkbox')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Jamie Lee' }));
    expect(screen.getByLabelText('Phone')).toHaveValue('(941) 555-2211');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });
});
