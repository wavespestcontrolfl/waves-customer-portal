// @vitest-environment jsdom
import React from 'react';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { BrandLogo, BrandName, MakerName, PayeeName } from './BrandLogo';
import { brandLogo } from '../../lib/brandLogos';
import { makerLogo } from '../../lib/makerBrands';

afterEach(cleanup);

test.each([
  [{ name: 'Renamed vendor', website: 'https://www.amazon.com/business' }, '/brands/amazon.ico'],
  [{ name: 'Renamed vendor', website: 'gemplers.com' }, '/brands/gemplers.png'],
  [{ name: 'solutions pest & lawn' }, '/brands/solutions-pest-lawn.ico'],
  [{ name: 'Walmart Business', website: null }, '/brands/walmart.ico'],
  [{ name: 'Home Depot', website: 'https://www.homedepot.com' }, '/brands/home-depot.ico'],
  [{ name: 'Costco', website: 'https://www.costco.com' }, '/brands/costco.svg'],
  [{ name: 'MyPestWarehouse', website: 'https://mypestwarehouse.com' }, '/brands/mypestwarehouse.jpg'],
  [{ name: 'A to Z Lawn Supply', website: 'https://www.atozlawnsupply.com' }, '/brands/a-to-z-lawn-supply.png'],
  [{ name: 'Pest Control Superstore', website: 'https://pestcontrolsuperstore.com' }, '/brands/pest-control-superstore.png'],
  [{ name: 'Ninja Patches', website: 'https://ninjapatches.com' }, '/brands/ninja-patches.png'],
  [{ name: 'Ninja Transfers', website: 'https://ninjatransfers.com' }, '/brands/ninja-transfers.png'],
  [{ name: 'Jiffy', website: 'https://www.jiffy.com' }, '/brands/jiffy.jpg'],
  [{ name: 'Foremost Hat', website: 'https://shop.foremosthat.com' }, '/brands/foremost-hat.png'],
  [{ name: 'WebstaurantStore', website: 'https://www.webstaurantstore.com' }, '/brands/webstaurantstore.png'],
])('finds the logo for %o', (vendor, file) => expect(brandLogo(vendor)).toBe(file));

test.each([
  [{ name: 'Target' }],
  [{ name: 'Amazon Landscaping' }],
  [{ name: 'Fixture', website: 'https://amazon.com.evil.example' }],
  [{ name: 'Fixture', website: 'https://notamazon.com' }],
  [{ name: 'Fixture', website: 'not a site' }],
  [{ name: '' }],
  [undefined],
])('gives no logo for %o', (vendor) => expect(brandLogo(vendor)).toBeNull());

test('every shipped logo is used, and every mapped file is shipped', async () => {
  const folder = resolve(process.cwd(), process.cwd().endsWith('client') ? '.' : 'client', 'public/brands');
  const source = await import('../../lib/brandLogos.js?raw');
  const money = await import('../../lib/moneyBrands.js?raw');
  const makers = await import('../../lib/makerBrands.js?raw');
  const bidSites = readFileSync(resolve(folder, '../../../server/services/bid-desk/sites.js'), 'utf8');
  const mapped = [...new Set([
    ...[...source.default.matchAll(/^ {2}\["([^"]+)"/gm)].map((m) => m[1]),
    ...[...makers.default.matchAll(/^ {2}\["([^"]+)"/gm)].map((m) => m[1]),
    ...[...money.default.matchAll(/^ {2}\[b\("([^"]+)"\)/gm)].map((m) => m[1]),
    ...[...bidSites.matchAll(/ logo: '([^']+)'/g)].map((m) => m[1]),
  ])].sort();
  expect(existsSync(folder)).toBe(true);
  expect(readdirSync(folder).filter((f) => f !== 'README.md').sort()).toEqual(mapped);
});

test('a logo that does not load turns into the first letter, and the name stays', () => {
  const { container } = render(<BrandName name="Gemplers" />);
  expect(screen.getByText('Gemplers')).toBeInTheDocument();
  fireEvent.error(container.querySelector('img'));
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText('G')).toBeInTheDocument();
});

test('an unknown vendor shows its first letter, hidden from screen readers', () => {
  const { container } = render(<BrandLogo name="synthetic Supply" />);
  expect(screen.getByText('S')).toBeInTheDocument();
  expect(container.firstChild).toHaveAttribute('aria-hidden', 'true');
});

test('a payee gets a logo only when it is a brand we know', () => {
  const { container, rerender } = render(<PayeeName of="Wawa">Fuel, truck 1</PayeeName>);
  expect(container.querySelector('img')).toHaveAttribute('src', '/brands/wawa.ico');
  expect(container).toHaveTextContent(/^Fuel, truck 1$/);
  rerender(<PayeeName of="Pat Example" />);
  expect(container.innerHTML).toBe('Pat Example');
});

test.each([
  ['LESCO Crosscheck Plus', '/brands/siteone.jpg'],
  ['LESCO / SiteOne', '/brands/siteone.jpg'],
  ['Bayer / Envu', '/brands/envu.png'],
  ['FlowZone', '/brands/flowzone.jpg'],
  ['Control Solutions, Inc.', '/brands/control-solutions.ico'],
  ['Rain Bird', '/brands/rain-bird.ico'],
  ['Fordham Supply', null],
  ['Works with FlowZone tanks', null],
  ['B&G', '/brands/bg-equipment.jpg'],
  ['Hunter', '/brands/hunter.jpg'],
  ['Orbit B-hyve', '/brands/orbit.jpg'],
  ['Quali-Pro Bifen I/T', '/brands/quali-pro.png'],
  ['Hunter Green Dye', null],
  ['Gowan', '/brands/gowan.jpg'],
  ['Aquatrols', '/brands/aquatrols.jpg'],
  ['Espoma', '/brands/espoma.jpg'],
  ['Hydretain', '/brands/hydretain.jpg'],
  ['OHP', '/brands/ohp.ico'],
  ['Valent', '/brands/valent.png'],
  ['Valentine Supply', null],
  ['Drexel Chemical', '/brands/drexel.png'],
  ['Prime Source, a division of Albaugh, LLC', '/brands/albaugh.ico'],
  ['J.T. Eaton & Co., Inc.', '/brands/jt-eaton.png'],
  ['Bayer / Roundup', '/brands/roundup.png'],
  ['Kirkland Signature', '/brands/costco.svg'],
  ['Quest for Green', null],
  ['Sparta', '/brands/carlisle.png'],
  ['Echo', '/brands/echo.png'],
  ['Echo backpack blower replacement straps', null],
  ["Grandpa Gus's", '/brands/grandpa-gus.png'],
  ['Red Devil', '/brands/red-devil.png'],
  ['Swan', null],
  ['TCP Global', '/brands/tcp-global.png'],
  ['Utopia Bedding', '/brands/utopia.png'],
  ['WORKPRO', '/brands/workpro.png'],
  ['Zoecon', '/brands/zoecon.svg'],
  ['Red Wolf', null],
  ['Vulcan', null],
  [undefined, null],
])('finds the maker of %s', (text, logo) => expect(makerLogo(text)).toBe(logo));

test('a maker without a logo gets its first letter', () => {
  const { container, rerender } = render(<MakerName of="Vulcan">Vulcan gloves</MakerName>);
  expect(container.querySelector('.waves-brand-logo')).toHaveTextContent('V');
  expect(container).toHaveTextContent('Vulcan gloves');
  rerender(<MakerName of="Ford">Ford Transit</MakerName>);
  expect(container.querySelector('img')).toHaveAttribute('src', '/brands/ford.svg');
});

test('no maker on file: the product name can find a logo but never gives a letter', () => {
  const { container, rerender } = render(<MakerName of={null} product="LESCO Crosscheck Plus">LESCO Crosscheck Plus</MakerName>);
  expect(container.querySelector('img')).toHaveAttribute('src', '/brands/siteone.jpg');
  rerender(<MakerName of={null} product="Wetting agent">Wetting agent</MakerName>);
  expect(container.innerHTML).toBe('Wetting agent');
  rerender(<MakerName of="Another brand" />);
  expect(container.innerHTML).toBe('Another brand');
});
