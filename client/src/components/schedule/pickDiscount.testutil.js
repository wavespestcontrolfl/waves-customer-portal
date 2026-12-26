import { fireEvent, screen, waitFor, within } from '@testing-library/react';

/** Picks a service's discount in New Appointment by its name, once the list has it. */
export async function pickDiscount(label, name) {
  const option = await waitFor(() => within(screen.getByLabelText(label)).getByRole('option', { name }));
  fireEvent.change(screen.getByLabelText(label), { target: { value: option.value } });
}
