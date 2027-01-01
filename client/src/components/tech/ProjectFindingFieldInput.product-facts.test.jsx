// @vitest-environment jsdom
// The EPA number and active ingredient print on a state certificate beside the product, so they
// must belong to the product that is named there.
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import ProjectFindingFieldInput, { productFacts } from './ProjectFindingFieldInput';

vi.mock('./DictationButton', () => ({ default: () => null }));

const CATALOG = [
  { id: 1, name: 'Termidor SC', epa_reg_number: '7969-210', active_ingredient: 'Fipronil' },
  { id: 2, name: 'Bora-Care', epa_reg_number: '64405-1', active_ingredient: 'Borate' },
  { id: 3, name: 'No Number On File' },
];
const PRODUCT = { key: 'product_name', label: 'Product used', type: 'product_search' };
const FACTS = [
  { key: 'epa_registration', label: 'EPA registration #', type: 'text' },
  { key: 'active_ingredient', label: 'Active ingredient', type: 'text' },
];
const TERMIDOR = { product_name: 'Termidor SC', epa_registration: '7969-210', active_ingredient: 'Fipronil' };

beforeEach(() => vi.stubGlobal('React', React));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

let values;
function FlatForm({ start }) {
  const [state, setState] = useState(start);
  values = state;
  return (
    <ProjectFindingFieldInput
      field={PRODUCT} id="product" name="product_name" value={state.product_name || ''} products={CATALOG}
      onChange={(value) => setState((prev) => ({ ...prev, product_name: value }))}
      onProductSelect={(change) => setState((prev) => ({ ...prev, ...productFacts([PRODUCT, ...FACTS], prev, change) }))}
    />
  );
}
function RowForm({ start }) {
  const [rows, setRows] = useState([start]);
  [values] = rows;
  return (
    <ProjectFindingFieldInput
      field={{ key: 'additional_applications', type: 'applications', itemLabel: 'Application', fields: [PRODUCT, ...FACTS] }}
      id="rows" name="additional_applications" value={rows} products={CATALOG} onChange={setRows}
    />
  );
}
const box = () => document.querySelector('input[name*="product_name"]');
const type = (text) => fireEvent.change(box(), { target: { value: text } });

describe.each([['the certificate', FlatForm], ['an added application', RowForm]])('%s', (_label, Form) => {
  test('a catalog product brings its own facts, blank when none are on file', () => {
    render(<Form start={TERMIDOR} />);
    fireEvent.focus(box());
    type('Bora');
    fireEvent.mouseDown(screen.getByText('Bora-Care'));
    expect(values).toMatchObject({ product_name: 'Bora-Care', epa_registration: '64405-1', active_ingredient: 'Borate' });
    type('No Number On File');
    expect(values).toMatchObject({ epa_registration: '', active_ingredient: '' });
  });

  test('a product that is not in the catalog never keeps the last one\'s EPA number', () => {
    render(<Form start={TERMIDOR} />);
    type('Another Termiticide');
    expect(values).toMatchObject({ product_name: 'Another Termiticide', epa_registration: '', active_ingredient: '' });
  });

  test('a number somebody typed stays', () => {
    render(<Form start={{ ...TERMIDOR, epa_registration: '7969-210-TYPED' }} />);
    type('Termidor SC ');
    expect(values).toMatchObject({ product_name: 'Termidor SC ', epa_registration: '7969-210-TYPED', active_ingredient: 'Fipronil' });
    type('Termidor SC Plus');
    expect(values).toMatchObject({ product_name: 'Termidor SC Plus', epa_registration: '7969-210-TYPED', active_ingredient: '' });
  });

  test('a typed catalog name takes the catalog\'s spelling', () => {
    render(<Form start={{}} />);
    type('termidor sc');
    expect(values).toMatchObject(TERMIDOR);
  });
});

test('a form without those fields gets none', () => {
  expect(productFacts([PRODUCT], {}, { product: CATALOG[0], previous: null })).toEqual({});
});

describe('a field with a service of its own', () => {
  const tagged = (id, name, service_lines) => ({ id, name, category: 'insecticide', service_lines });
  const products = [tagged(1, 'Taurus SC', ['termite', 'pest']), tagged(2, 'Tim-bor', ['termite']), tagged(3, 'Trelona ATBS Bait Station', ['termite']), tagged(4, 'Celsius WG', ['lawn'])];
  const offered = (lane, value) => {
    render(<ProjectFindingFieldInput field={{ ...PRODUCT, lane }} id="p" name="product_name" value={value} products={products} onChange={() => {}} />);
    fireEvent.focus(box());
    return products.map(({ name }) => name).filter((name) => screen.queryByText(name));
  };

  test.each([['termite', ['Taurus SC', 'Tim-bor']], ['slab', ['Taurus SC']]])('%s lists its own products', (lane, names) => {
    expect(offered(lane, '')).toEqual(names);
  });
  test('another product shows only when what is typed is none of its own', () => {
    expect(offered('slab', 'cels')).toEqual(['Celsius WG']);
  });
});
