// Tests only. A person's buttons and details show once their row is open.
import { fireEvent, screen } from '@testing-library/react';

// Opens a person on the Roster (the first one when no name is given) and leaves an open one open.
export async function openPerson(name) {
  await screen.findByRole('table', { name: 'Technicians' });
  const row = screen.getAllByRole('button').find((b) => b.classList.contains('inv-row-toggle') && (!name || b.getAttribute('aria-label') === name));
  if (row.getAttribute('aria-expanded') !== 'true') fireEvent.click(row);
}

// Opens a person, then finds one of their buttons.
export async function personButton(button, name) {
  await openPerson(name);
  return screen.findByRole('button', { name: button });
}
