// Which sale is next, and when a low product can wait for it (owner 2026-12-26: "wait for Presidents' Day").
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockDemand = jest.fn(async () => new Map());
jest.mock('../services/procurement/weekly-buy-list', () => ({ readFullDemand: (...args) => mockDemand(...args) }));
const { comingSales, saleToWatch, saleToWaitFor, lastsPast, addSaleWaits, waitText, watchText } = require('../services/procurement/sale-days');

const day = (ymd) => new Date(`${ymd}T12:00:00Z`);
beforeEach(() => { mockDemand.mockReset(); mockDemand.mockResolvedValue(new Map()); });

test('a year of sale days', () => {
  expect(comingSales(day('2027-01-04')).slice(0, 7).map((s) => [s.name, s.from, s.to])).toEqual([
    ["Presidents' Day", '2027-02-12', '2027-02-15'], ['Memorial Day', '2027-05-28', '2027-05-31'], ['July 4', '2027-07-02', '2027-07-05'],
    ['SiteOne early-order', '2027-09-01', '2027-09-07'], ['Labor Day', '2027-09-03', '2027-09-06'], ['Black Friday', '2027-11-26', '2027-11-29'],
    ['New Year', '2027-12-30', '2028-01-02'],
  ]);
});

test('waits only for a sale that has not opened, within three weeks, at a store that runs it', () => {
  expect(saleToWaitFor('SiteOne', day('2027-01-21'))).toBeNull();
  expect(saleToWaitFor('SiteOne', day('2027-01-22')).name).toBe("Presidents' Day");
  expect(saleToWaitFor('SiteOne', day('2027-02-12'))).toBeNull();
  expect(saleToWaitFor('SiteOne', day('2027-08-20')).name).toBe('SiteOne early-order');
  expect(saleToWaitFor('Amazon', day('2027-08-20')).name).toBe('Labor Day');
});

test('the reminder starts a week before and ends with the sale', () => {
  expect(saleToWatch(day('2027-02-04'))).toBeNull();
  expect(watchText(saleToWatch(day('2027-02-05')))).toBe("Presidents' Day sales usually start about Feb 12. Check the store's price before you buy.");
  expect(watchText(saleToWatch(day('2027-02-15')))).toBe("Presidents' Day sales usually run until about Feb 15. Check the store's price before you buy.");
  expect(saleToWatch(day('2027-02-16'))).toBeNull();
  expect(saleToWatch(day('2027-08-26'), ['Amazon'])).toBeNull();
  expect(saleToWatch(day('2027-08-26'), ['Amazon', 'SiteOne']).name).toBe('SiteOne early-order');
});

test('stock must outlast the sale and a week of delivery, and unknown use never waits', () => {
  const sale = saleToWaitFor('SiteOne', day('2027-02-01')); // Feb 1 through Feb 22 = 22 days
  const lasts = (over) => lastsPast({ sale, supply: 23, dailyUse: 1, now: day('2027-02-01'), ...over });
  expect(lasts()).toBe(true);
  expect(lasts({ supply: 22 })).toBe(false);
  expect(lasts({ booked: 23 })).toBe(false);
  expect(lasts({ dailyUse: 0 })).toBe(true);
  expect(lasts({ dailyUse: 0, supply: 0 })).toBe(false);
  expect(lasts({ dailyUse: null })).toBe(false);
});

describe('the advice on a low item', () => {
  const now = day('2027-02-01');
  const low = (over = {}, extra = {}) => ({ item: { productId: 'p1', onHand: 23, onOrder: 0, vendorName: 'SiteOne', ...over }, reason: 'level', dailyUse: 1, ...extra });
  let counted;
  const knex = () => ({ whereIn: () => ({ select: async () => [{ id: 'p1', inventory_on_hand: counted }] }) });
  beforeEach(() => { counted = '23'; });
  const advise = async (candidate) => { await addSaleWaits([candidate], { knex, now }); return waitText(candidate.item.waitFor); };

  test('says which sale', async () => {
    expect(await advise(low())).toBe("can wait for Presidents' Day sales, about Feb 12");
    expect(mockDemand).toHaveBeenCalledWith(expect.objectContaining({ fromDate: '2027-02-01', toDate: '2027-02-22' }));
  });
  test('never for a product booked visits run short of, one with a deal now, or one the visits until then use up', async () => {
    expect(await advise(low({}, { reason: 'upcoming' }))).toBeNull();
    expect(await advise(low({ activeDeal: { kind: 'promo_price' } }))).toBeNull();
    expect(mockDemand).not.toHaveBeenCalled();
    mockDemand.mockResolvedValue(new Map([['p1', 24]]));
    expect(await advise(low())).toBeNull();
  });
  test('a visit finished while the visits were read: its stock is gone too', async () => {
    counted = '15';
    expect(await advise(low())).toBeNull();
  });
  test('a failed read of the visits gives no advice and does not throw', async () => {
    mockDemand.mockRejectedValue(new Error('capped'));
    expect(await advise(low())).toBeNull();
  });
});
