// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { VisitSettingsRows, visitSettingsState } from './VisitSettings';

afterEach(cleanup);

const people = [{ name: 'Ana' }, { name: 'Ben' }, { name: 'Cal' }];
const renderRows = (propertyPrefs) => render(
  <VisitSettingsRows state={visitSettingsState({ view: null, hidden: false, prefs: {}, prefsError: false, propertyPrefs, propertyPrefsError: false })} maxContacts={3} />,
);

it('counts contacts shared by two saved properties once', () => {
  renderRows(['a', 'b'].map((id) => ({ id, customerId: 'c1', contactsShared: true, serviceContacts: people })));
  expect(screen.getByText('3 added')).toBeInTheDocument();
});

it('adds up the contacts of separate profiles', () => {
  renderRows(['c1', 'c2'].map((id) => ({ id, serviceContacts: people.slice(0, 2) })));
  expect(screen.getByText('4 added')).toBeInTheDocument();
});
