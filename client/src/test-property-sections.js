// My Property opens one question group at a time, and a group's fields mount
// when it is first opened. Tests that fill a field open its group as a customer
// does; earlier groups keep their fields mounted while closed.
import { fireEvent, screen } from '@testing-library/react';

export async function openPropertySection(title) {
  const row = await screen.findByRole('button', { name: new RegExp(`^${title}`), expanded: false });
  fireEvent.click(row);
}
