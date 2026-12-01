// @vitest-environment jsdom
// Pins the Account-menu profile edit (GATE_CUSTOMER_PROFILE_EDIT): hidden while the gate is off, the form opens
// pre-filled, a bad email or empty first name never reaches the server, a save sends the three fields and then
// re-reads /auth/me, and a server refusal shows its message and keeps the form open.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/api', () => ({ default: { updateCustomerProfile: vi.fn(), confirmCustomerEmail: vi.fn() } }));

import api from '../../utils/api';
import ProfileEditCard from './ProfileEditCard';

const customer = { profileEdit: true, firstName: 'Pat', lastName: 'Sample', email: 'pat.sample@example.test', phone: '9415550100' };
const renderCard = (props = {}) => render(<ProfileEditCard customer={customer} refreshCustomer={vi.fn().mockResolvedValue(undefined)} {...props} />);

beforeEach(() => { api.updateCustomerProfile.mockReset(); api.confirmCustomerEmail.mockReset(); });
afterEach(cleanup);

describe('ProfileEditCard', () => {
  it.each([
    ['gate off', { ...customer, profileEdit: false }],
    ['cancelled account', { ...customer, cancelled: true }],
    ['contact session', { ...customer, actor: { kind: 'contact' } }],
  ])('renders nothing for %s', (_label, who) => {
    const { container } = renderCard({ customer: who });
    expect(container).toBeEmptyDOMElement();
  });

  it('opens a form pre-filled with the current name and email, with no phone field', () => {
    renderCard();
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    expect(screen.getByLabelText('First name')).toHaveValue('Pat');
    expect(screen.getByLabelText('Last name')).toHaveValue('Sample');
    expect(screen.getByLabelText('Email')).toHaveValue('pat.sample@example.test');
    expect(screen.queryByLabelText(/phone/i)).toBeNull();
  });

  it('checks only the fields that changed: a bad email blocks, an empty first name blocks', () => {
    renderCard();
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    expect(screen.getByRole('alert')).toHaveTextContent('valid email');
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'pat.sample@example.test' } });
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: '  ' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    expect(screen.getByRole('alert')).toHaveTextContent('first name');
    expect(api.updateCustomerProfile).not.toHaveBeenCalled();
  });

  it('sends only the edited fields: a name-only save leaves the email out', async () => {
    api.updateCustomerProfile.mockResolvedValue({ changed: ['firstName'] });
    const refreshCustomer = vi.fn().mockResolvedValue(undefined);
    renderCard({ refreshCustomer });
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: ' Sam ' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    await waitFor(() => expect(refreshCustomer).toHaveBeenCalledTimes(1));
    expect(api.updateCustomerProfile).toHaveBeenCalledWith({ firstName: 'Sam' });
    expect(screen.queryByTestId('profile-edit-form')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(/^Saved\.$/);
  });

  // Regression: the opening snapshot held the raw /auth/me values while the submitted ones were trimmed, so a stored
  // name with outer spaces read as edited and rode along on an email-only save.
  it('a stored name with outer spaces is not an edit: an email-only save sends the email alone', async () => {
    api.updateCustomerProfile.mockResolvedValue({ changed: [], emailPending: { email: 'new.address@example.test', expiresInMinutes: 15 } });
    renderCard({ customer: { ...customer, firstName: ' Pat ', lastName: 'Sample ' } });
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'new.address@example.test' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    await waitFor(() => expect(api.updateCustomerProfile).toHaveBeenCalledTimes(1));
    expect(api.updateCustomerProfile).toHaveBeenCalledWith({ email: 'new.address@example.test' });
  });

  it('a customer with no email on file can change a name without entering one', async () => {
    api.updateCustomerProfile.mockResolvedValue({ changed: ['lastName'] });
    renderCard({ customer: { ...customer, email: '' } });
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Example' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    await waitFor(() => expect(api.updateCustomerProfile).toHaveBeenCalledWith({ lastName: 'Example' }));
  });

  describe('a new email takes two steps', () => {
    const NEW = 'new.address@example.test';
    const startEmailChange = async (extra = {}) => {
      api.updateCustomerProfile.mockResolvedValue({ changed: [], emailPending: { email: NEW, expiresInMinutes: 15 }, ...extra });
      const refreshCustomer = vi.fn().mockResolvedValue(undefined);
      renderCard({ refreshCustomer });
      fireEvent.click(screen.getByTestId('profile-edit-open'));
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: ` ${NEW} ` } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await screen.findByTestId('profile-code-form');
      return refreshCustomer;
    };

    it('Save sends the trimmed email, then asks for the code mailed to it; the email is not saved yet', async () => {
      const refreshCustomer = await startEmailChange();
      expect(api.updateCustomerProfile).toHaveBeenCalledWith({ email: NEW });
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We sent a code to ${NEW}`);
      expect(screen.queryByTestId('profile-edit-form')).toBeNull();
      expect(refreshCustomer).not.toHaveBeenCalled();
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('Confirm stays off until 6 digits are typed, strips non-digits, then confirms and re-reads /auth/me', async () => {
      api.confirmCustomerEmail.mockResolvedValue({ changed: ['email'] });
      const refreshCustomer = await startEmailChange();
      const confirmBtn = screen.getByTestId('profile-code-confirm');
      expect(confirmBtn).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Code'), { target: { value: '12a34 5' } });
      expect(screen.getByLabelText('Code')).toHaveValue('12345');
      expect(confirmBtn).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Code'), { target: { value: '123456' } });
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(refreshCustomer).toHaveBeenCalledTimes(1));
      expect(api.confirmCustomerEmail).toHaveBeenCalledWith({ code: '123456', email: NEW });
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
      expect(screen.getByRole('status')).toHaveTextContent(/^Saved\.$/);
    });

    it('a wrong code shows the server words and keeps the code step open', async () => {
      api.confirmCustomerEmail.mockRejectedValue(Object.assign(new Error('That code is not right. Check the newest email and try again.'), { attemptsLeft: 3 }));
      const refreshCustomer = await startEmailChange();
      fireEvent.change(screen.getByLabelText('Code'), { target: { value: '000000' } });
      fireEvent.click(screen.getByTestId('profile-code-confirm'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('not right'));
      expect(screen.getByRole('alert')).toHaveTextContent('3 tries left');
      expect(screen.getByTestId('profile-code-form')).toBeInTheDocument();
      expect(refreshCustomer).not.toHaveBeenCalled();
    });

    it('Send a new code asks the server again for the same address and clears the typed code', async () => {
      await startEmailChange();
      fireEvent.change(screen.getByLabelText('Code'), { target: { value: '123456' } });
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(api.updateCustomerProfile).toHaveBeenCalledTimes(2));
      expect(api.updateCustomerProfile).toHaveBeenLastCalledWith({ email: NEW });
      expect(screen.getByLabelText('Code')).toHaveValue('');
    });

    // Regression: another tab confirmed the address, so the resend answers "no change" with no emailPending. The card
    // closed but kept the pending address, and Edit went straight back to the obsolete code prompt.
    it('a resend the server answers with no change (the address is already saved): leaves the code step, re-reads /auth/me, and Edit opens the form', async () => {
      const refreshCustomer = await startEmailChange();
      api.updateCustomerProfile.mockResolvedValue({ changed: [] });
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved.'));
      expect(refreshCustomer).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
      fireEvent.click(screen.getByTestId('profile-edit-open'));
      expect(screen.getByTestId('profile-edit-form')).toBeInTheDocument();
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
    });

    it('a resend the server limits shows its message and keeps the step open', async () => {
      await startEmailChange();
      api.updateCustomerProfile.mockRejectedValue(new Error('Too many profile changes. Please try again later.'));
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many profile changes'));
      expect(screen.getByTestId('profile-code-form')).toBeInTheDocument();
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We sent a code to ${NEW}`);
      expect(screen.getByTestId('profile-code-resend')).not.toBeDisabled();
    });

    it('a resend refused as unavailable clears the stale "We sent a code" copy, disables Confirm and Resend, and lets the customer try another email', async () => {
      const onPendingEmailChange = vi.fn();
      function ControlledCard() {
        const [pendingEmail, setPendingEmail] = React.useState('');
        return (
          <ProfileEditCard
            customer={customer}
            refreshCustomer={vi.fn().mockResolvedValue(undefined)}
            pendingEmail={pendingEmail}
            onPendingEmailChange={(next) => { onPendingEmailChange(next); setPendingEmail(next); }}
          />
        );
      }
      api.updateCustomerProfile.mockResolvedValueOnce({ changed: [], emailPending: { email: NEW, expiresInMinutes: 15 } });
      render(<ControlledCard />);
      fireEvent.click(screen.getByTestId('profile-edit-open'));
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: NEW } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await screen.findByTestId('profile-code-form');
      fireEvent.change(screen.getByLabelText('Code'), { target: { value: '123456' } });

      api.updateCustomerProfile.mockRejectedValueOnce(
        Object.assign(new Error("We can't send email to that address. Please call or text the office."), {
          status: 409,
          code: 'email_unavailable_for_code',
        }),
      );
      fireEvent.click(screen.getByTestId('profile-code-resend'));

      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("We can't send email to that address."));
      const form = screen.getByTestId('profile-code-form');
      expect(form).not.toHaveTextContent('We sent a code');
      expect(form).toHaveTextContent(`We could not send a code to ${NEW}.`);
      expect(screen.getByLabelText('Code')).toBeDisabled();
      expect(screen.getByLabelText('Code')).toHaveValue('');
      expect(screen.getByTestId('profile-code-confirm')).toBeDisabled();
      expect(screen.getByTestId('profile-code-resend')).toBeDisabled();
      expect(onPendingEmailChange).toHaveBeenLastCalledWith('');

      fireEvent.click(screen.getByTestId('profile-code-change-email'));
      expect(screen.getByTestId('profile-edit-form')).toBeInTheDocument();
      expect(screen.getByLabelText('Email')).toHaveValue(NEW);
      expect(screen.queryByRole('alert')).toBeNull();

      const FIXED = 'fixed.address@example.test';
      api.updateCustomerProfile.mockResolvedValueOnce({ changed: [], emailPending: { email: FIXED, expiresInMinutes: 15 } });
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: FIXED } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await screen.findByTestId('profile-code-form');
      expect(api.updateCustomerProfile).toHaveBeenLastCalledWith({ email: FIXED });
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We sent a code to ${FIXED}`);
    });

    it('closing and reopening the Account menu after a blocked resend does not revive a stale code prompt', async () => {
      function ControlledHost() {
        const [pendingEmail, setPendingEmail] = React.useState(NEW);
        const [openMenu, setOpenMenu] = React.useState(true);
        return (
          <div>
            <button type="button" data-testid="toggle-menu" onClick={() => setOpenMenu((v) => !v)}>Toggle</button>
            {openMenu && (
              <ProfileEditCard
                customer={customer}
                refreshCustomer={vi.fn().mockResolvedValue(undefined)}
                pendingEmail={pendingEmail}
                onPendingEmailChange={setPendingEmail}
              />
            )}
          </div>
        );
      }
      render(<ControlledHost />);
      api.updateCustomerProfile.mockRejectedValueOnce(
        Object.assign(new Error("We can't send email to that address. Please call or text the office."), {
          status: 409,
          code: 'email_unavailable_for_code',
        }),
      );
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("We can't send email to that address."));
      fireEvent.click(screen.getByTestId('toggle-menu'));
      fireEvent.click(screen.getByTestId('toggle-menu'));
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
      expect(screen.getByTestId('profile-edit-open')).toBeInTheDocument();
    });

    it('a resend that fails at the mail provider clears the stale prompt, keeps Resend enabled without cooldown, and lets a retry succeed', async () => {
      await startEmailChange();
      api.updateCustomerProfile.mockRejectedValueOnce(
        Object.assign(new Error('We could not send the code. Please try again in a moment.'), {
          status: 502,
          code: 'code_send_failed',
        }),
      );
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('could not send the code'));
      expect(screen.getByTestId('profile-code-form')).not.toHaveTextContent('We sent a code');
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We could not send a new code to ${NEW}.`);
      expect(screen.getByLabelText('Code')).toBeDisabled();
      expect(screen.getByTestId('profile-code-confirm')).toBeDisabled();
      expect(screen.getByTestId('profile-code-resend')).not.toBeDisabled();

      api.updateCustomerProfile.mockResolvedValueOnce({ changed: [], emailPending: { email: NEW, expiresInMinutes: 15 } });
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We sent a code to ${NEW}`));
      expect(screen.getByLabelText('Code')).not.toBeDisabled();
      expect(screen.getByTestId('profile-code-resend')).toBeDisabled();
    });

    it('a retry after code_send_failed when another tab already confirmed the email closes as Saved and refreshes', async () => {
      const refreshCustomer = await startEmailChange();
      api.updateCustomerProfile.mockRejectedValueOnce(
        Object.assign(new Error('We could not send the code. Please try again in a moment.'), {
          status: 502,
          code: 'code_send_failed',
        }),
      );
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('could not send the code'));

      api.updateCustomerProfile.mockResolvedValueOnce({ changed: [] });
      fireEvent.click(screen.getByTestId('profile-code-resend'));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Saved\.$/));
      expect(refreshCustomer).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
    });

    it('a confirm refused as email_unavailable clears the stale prompt, disables Confirm and Resend, and offers Try another email', async () => {
      await startEmailChange();
      api.confirmCustomerEmail.mockRejectedValueOnce(
        Object.assign(new Error('That email address cannot be used here. Please call or text the office to change it.'), {
          status: 409,
          code: 'email_unavailable',
        }),
      );
      fireEvent.change(screen.getByLabelText('Code'), { target: { value: '123456' } });
      fireEvent.click(screen.getByTestId('profile-code-confirm'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('cannot be used here'));
      expect(screen.getByTestId('profile-code-form')).not.toHaveTextContent('We sent a code');
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We could not update your email to ${NEW}.`);
      expect(screen.getByTestId('profile-code-confirm')).toBeDisabled();
      expect(screen.getByTestId('profile-code-resend')).toBeDisabled();
      fireEvent.click(screen.getByTestId('profile-code-change-email'));
      expect(screen.getByTestId('profile-edit-form')).toBeInTheDocument();
      expect(screen.getByLabelText('Email')).toHaveValue(NEW);
    });

    it('Try another email from step 2 opens the edit form with the attempted address so a typo can be fixed in one tap', async () => {
      await startEmailChange();
      fireEvent.click(screen.getByTestId('profile-code-change-email'));
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
      expect(screen.getByTestId('profile-edit-form')).toBeInTheDocument();
      expect(screen.getByLabelText('First name')).toHaveValue('Pat');
      expect(screen.getByLabelText('Email')).toHaveValue(NEW);
    });

    it('a name and a new email together: the name is saved and re-read at once, the email waits for its code', async () => {
      api.updateCustomerProfile.mockResolvedValue({ changed: ['firstName'], emailPending: { email: NEW, expiresInMinutes: 15 } });
      const refreshCustomer = vi.fn().mockResolvedValue(undefined);
      renderCard({ refreshCustomer });
      fireEvent.click(screen.getByTestId('profile-edit-open'));
      fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Sam' } });
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: NEW } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await screen.findByTestId('profile-code-form');
      expect(api.updateCustomerProfile).toHaveBeenCalledWith({ firstName: 'Sam', email: NEW });
      expect(refreshCustomer).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('Name saved.');
    });

    it('controlled pendingEmail preserves step 2 across unmount/remount of the Account menu', () => {
      const { rerender } = render(<ProfileEditCard customer={customer} refreshCustomer={vi.fn()} pendingEmail={NEW} onPendingEmailChange={vi.fn()} />);
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We sent a code to ${NEW}`);
      rerender(<div />);
      rerender(<ProfileEditCard customer={customer} refreshCustomer={vi.fn()} pendingEmail={NEW} onPendingEmailChange={vi.fn()} />);
      expect(screen.getByTestId('profile-code-form')).toHaveTextContent(`We sent a code to ${NEW}`);
    });

    it('a combined save whose code email fails: the saved name is shown, the baseline resets, and the retry sends only the email', async () => {
      const failure = Object.assign(new Error('We could not send the code. Please try again in a moment.'), {
        status: 502, code: 'code_send_failed', changed: ['firstName'], profile: { firstName: 'Sam', lastName: 'Sample', email: 'pat.sample@example.test' },
      });
      api.updateCustomerProfile.mockRejectedValueOnce(failure);
      const refreshCustomer = vi.fn().mockResolvedValue(undefined);
      renderCard({ refreshCustomer });
      fireEvent.click(screen.getByTestId('profile-edit-open'));
      fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Sam' } });
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: NEW } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('could not send the code'));
      expect(refreshCustomer).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('profile-edit-form')).toBeInTheDocument();
      // Retry: the name is no longer an outstanding edit.
      api.updateCustomerProfile.mockResolvedValueOnce({ changed: [], emailPending: { email: NEW, expiresInMinutes: 15 } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await screen.findByTestId('profile-code-form');
      expect(api.updateCustomerProfile).toHaveBeenLastCalledWith({ email: NEW });
    });

    it('a failure that saved nothing does not refresh the customer', async () => {
      api.updateCustomerProfile.mockRejectedValueOnce(Object.assign(new Error('We could not send the code.'), { status: 502, changed: [], profile: {} }));
      const refreshCustomer = vi.fn();
      renderCard({ refreshCustomer });
      fireEvent.click(screen.getByTestId('profile-edit-open'));
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: NEW } });
      fireEvent.click(screen.getByTestId('profile-edit-save'));
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      expect(refreshCustomer).not.toHaveBeenCalled();
    });

    it('Cancel closes the code step without confirming', async () => {
      await startEmailChange();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByTestId('profile-code-form')).toBeNull();
      expect(api.confirmCustomerEmail).not.toHaveBeenCalled();
    });
  });

  it('nothing edited: no request, says there is nothing to save', () => {
    renderCard();
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    expect(api.updateCustomerProfile).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('No changes to save.');
  });

  it('a server answer with no changed fields reads as no change, never as saved or emailed', async () => {
    api.updateCustomerProfile.mockResolvedValue({ changed: [] });
    renderCard();
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Sam' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('No changes to save.'));
    expect(screen.getByRole('status')).not.toHaveTextContent(/email/i);
  });

  it('shows the server message and keeps the form open when the save fails', async () => {
    api.updateCustomerProfile.mockRejectedValue(new Error('Too many profile changes. Please try again later.'));
    const refreshCustomer = vi.fn();
    renderCard({ refreshCustomer });
    fireEvent.click(screen.getByTestId('profile-edit-open'));
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Sam' } });
    fireEvent.click(screen.getByTestId('profile-edit-save'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many profile changes'));
    expect(screen.getByTestId('profile-edit-form')).toBeInTheDocument();
    expect(refreshCustomer).not.toHaveBeenCalled();
  });
});
