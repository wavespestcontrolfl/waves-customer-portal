'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  stableTransactionKey,
  isBusinessSpendRow,
  findLargeCharges,
  findDuplicateCharges,
  buildDailyDigestContent,
  runCardSpendSpikeAlerts,
  runCardSpendDailyDigest,
} = require('../services/card-spend-alerts');

function makeDbReturning(rows) {
  const chain = {
    whereIn: jest.fn(() => chain),
    where: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    select: jest.fn(async () => rows),
  };
  return jest.fn(() => chain);
}

describe('card-spend-alerts pure detectors', () => {
  test('findLargeCharges returns debits >= threshold and skips ignored rows', () => {
    const rows = [
      { id: 't1', amount: 405, account_label: 'capital-one-card-6646', description: 'SUPPLIER A' },
      { id: 't2', amount: 249.99, account_label: 'capital-one-card-6646', description: 'SUPPLIER B' },
      { id: 't3', amount: 250, account_label: 'capital-one-checking-3965', description: 'SUPPLIER C' },
      { id: 't4', amount: 500, account_label: 'capital-one-card-6646', description: 'IGNORED', status: 'ignored' },
    ];
    expect(findLargeCharges(rows, { threshold: 250 }).map((r) => r.id)).toEqual(['t1', 't3']);
  });

  test('findDuplicateCharges catches identical same-day or next-day charges on the same account', () => {
    const rows = [
      { id: 'b2', account_label: 'capital-one-card-6646', txn_date: '2026-11-28', description: 'ADS7636809139', amount: 100.00 },
      { id: 'b1', account_label: 'capital-one-card-6646', txn_date: '2026-11-28', description: 'ADS7636809139', amount: 100.00 },
      // Below $10 minimum: ignored
      { id: 's1', account_label: 'capital-one-card-6646', txn_date: '2026-11-28', description: 'TINY FEE', amount: 2.21 },
      { id: 's2', account_label: 'capital-one-card-6646', txn_date: '2026-11-28', description: 'TINY FEE', amount: 2.21 },
      // 3 days apart: not a 24h duplicate
      { id: 'far1', account_label: 'capital-one-card-6646', txn_date: '2026-11-25', description: 'FUEL STATION', amount: 55.00 },
      { id: 'far2', account_label: 'capital-one-card-6646', txn_date: '2026-11-28', description: 'FUEL STATION', amount: 55.00 },
    ];
    const pairs = findDuplicateCharges(rows);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].pairKey).toBe('b1:b2');
    expect(pairs[0].amount).toBe(100);
  });

  test('buildDailyDigestContent returns null on empty list and summarizes charges largest-first', () => {
    expect(buildDailyDigestContent([], '2026-12-01')).toBeNull();
    const out = buildDailyDigestContent([
      { id: '1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'HARDWARE STORE', amount: 29.81 },
      { id: '2', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'SUPPLY CO', amount: 405.00 },
    ], '2026-12-01');
    expect(out.count).toBe(2);
    expect(out.title).toContain('$434.81');
    expect(out.title).toContain('2 business charges');
    expect(out.body).toContain('SUPPLY CO ($405)');
    expect(out.detail).toContain('••6646');
  });

  test('excludes internal transfers and card payments while respecting operator and ledger-rule overrides', () => {
    // Matcher ignore suggestion (unmatched card payment from checking) -> excluded
    expect(isBusinessSpendRow({
      id: 'xfer-1', status: 'unmatched', description: 'CAPITAL ONE AUTOPAY PYMT',
      suggestion: { ignore: true, reason: 'looks like an internal transfer/card payment' },
    })).toBe(false);
    // Fresh Plaid row before matcher runs (suggestion null) -> excluded via transferSuggestion
    expect(isBusinessSpendRow({
      id: 'xfer-2', status: 'unmatched', description: 'ONLINE PYMT CRCARDPMT', suggestion: null,
    })).toBe(false);
    // Explicit personal or transfer ruling -> excluded
    expect(isBusinessSpendRow({
      id: 'xfer-3', status: 'unmatched', description: 'GENERIC VENDOR', suggestion: { decision: 'transfer' },
    })).toBe(false);
    expect(isBusinessSpendRow({
      id: 'xfer-4', status: 'unmatched', description: 'GENERIC VENDOR', suggestion: { personal: true },
    })).toBe(false);
    // Operator confirmed as real business expense -> included even with AUTOPAY in description
    expect(isBusinessSpendRow({
      id: 'ovr-1', status: 'matched_expense', description: 'VERIZON WIRELESS AUTOPAY',
      suggestion: { ignore: true },
    })).toBe(true);
    expect(isBusinessSpendRow({
      id: 'ovr-2', status: 'created_expense', description: 'INSURANCE ONLINE PYMT', suggestion: null,
    })).toBe(true);
    // Owner ledger rule cleared matcher ignore flag (examined: true, no ignore/personal) -> included
    expect(isBusinessSpendRow({
      id: 'ovr-3', status: 'unmatched', description: 'STATE FARM AUTOPAY',
      suggestion: { examined: true, rule: 'rule-1', categoryName: 'Insurance' },
    })).toBe(true);
    // Non-transfer Inbox decision -> included
    expect(isBusinessSpendRow({
      id: 'ovr-4', status: 'unmatched', description: 'HOSTING AUTOPAY',
      suggestion: { decision: 'later' },
    })).toBe(true);

    // End-to-end across large, duplicate, and daily digest
    const mixed = [
      { id: 'pay-1', account_label: 'capital-one-checking-3965', txn_date: '2026-12-01', description: 'CAPITAL ONE CRCARDPMT', amount: 1850, status: 'unmatched', suggestion: { ignore: true } },
      { id: 'pay-2', account_label: 'capital-one-checking-3965', txn_date: '2026-12-01', description: 'CAPITAL ONE CRCARDPMT', amount: 1850, status: 'unmatched', suggestion: null },
      { id: 'real-1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'VERIZON WIRELESS AUTOPAY', amount: 280, status: 'matched_expense', suggestion: null },
    ];
    expect(findLargeCharges(mixed, { threshold: 250 }).map((r) => r.id)).toEqual(['real-1']);
    expect(findDuplicateCharges(mixed)).toEqual([]);
    const digest = buildDailyDigestContent(mixed, '2026-12-01');
    expect(digest.count).toBe(1);
    expect(digest.total).toBe(280);
  });
});

describe('card-spend-alerts runners', () => {
  test('skips cleanly when INVOICE_OK_ACCOUNT_LABELS is empty', async () => {
    const trigger = jest.fn();
    const r1 = await runCardSpendSpikeAlerts({ database: makeDbReturning([]), okLabels: new Set(), trigger });
    const r2 = await runCardSpendDailyDigest({ database: makeDbReturning([]), okLabels: new Set(), trigger });
    expect(r1.skipped).toBe('ok_labels_unset');
    expect(r2.skipped).toBe('ok_labels_unset');
    expect(trigger).not.toHaveBeenCalled();
  });

  test('runCardSpendSpikeAlerts fires keyed card_spend_alert for large and duplicate debits', async () => {
    const rows = [
      { id: 'tx-big', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'CHEMICAL SUPPLY', amount: 310.50 },
      { id: 'tx-d1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'AD NETWORK', amount: 100.00 },
      { id: 'tx-d2', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'AD NETWORK', amount: 100.00 },
    ];
    const trigger = jest.fn(async () => ({ bellWritten: true }));
    const res = await runCardSpendSpikeAlerts({
      database: makeDbReturning(rows),
      now: new Date('2026-12-01T18:00:00Z'),
      okLabels: new Set(['capital-one-card-6646']),
      threshold: 250,
      trigger,
    });
    expect(res).toMatchObject({ scanned: 3, large: 1, duplicates: 1, alertedLarge: 1, alertedDuplicates: 1 });
    expect(trigger).toHaveBeenCalledWith(
      'card_spend_alert',
      expect.objectContaining({ title: expect.stringContaining('$310.50'), link: '/admin/tax?tab=bankimport' }),
      { dedupeKey: 'card-spend-large:tx-big' },
    );
    expect(trigger).toHaveBeenCalledWith(
      'card_spend_alert',
      expect.objectContaining({ title: expect.stringContaining('duplicate $100'), link: '/admin/tax?tab=bankimport' }),
      { dedupeKey: 'card-spend-dup:tx-d1:tx-d2' },
    );
  });

  test('runCardSpendDailyDigest stays silent when zero debits posted and fires once per ET day when present', async () => {
    const trigger = jest.fn(async () => ({ bellWritten: true }));
    const emptyRes = await runCardSpendDailyDigest({
      database: makeDbReturning([]),
      now: new Date('2026-12-01T23:00:00Z'),
      okLabels: new Set(['capital-one-card-6646']),
      trigger,
    });
    expect(emptyRes.skipped).toBe('no_charges');
    expect(trigger).not.toHaveBeenCalled();

    const rows = [
      { id: 'tx-1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'FUEL DEPOT', amount: 64.20 },
      { id: 'tx-ignored', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'IGNORED', amount: 999.00, status: 'ignored' },
    ];
    const sentRes = await runCardSpendDailyDigest({
      database: makeDbReturning(rows),
      now: new Date('2026-12-01T23:00:00Z'), // 6:00 PM EST on 2026-12-01
      okLabels: new Set(['capital-one-card-6646']),
      trigger,
    });
    expect(sentRes).toMatchObject({ count: 1, sent: true });
    expect(trigger).toHaveBeenCalledWith(
      'card_spend_daily_digest',
      expect.objectContaining({ day: '2026-12-01', title: expect.stringContaining('$64.20'), link: '/admin/tax?tab=bankimport' }),
      { dedupeKey: 'card-spend-digest:2026-12-01', feed: 'activity' },
    );
  });

  test('keys large and duplicate alerts by plaid_transaction_id/row_hash so Plaid supersedes keep identical dedupeKey', async () => {
    expect(stableTransactionKey({ id: 'u1', plaid_transaction_id: 'plaid-abc', row_hash: 'h1' })).toBe('plaid:plaid-abc');
    expect(stableTransactionKey({ id: 'u1', plaid_transaction_id: null, row_hash: 'h1' })).toBe('hash:h1');
    expect(stableTransactionKey({ id: 'u1' })).toBe('u1');

    const beforeSupersede = [
      { id: 'uuid-old-big', plaid_transaction_id: 'plaid-big-1', row_hash: 'hash-big-1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'CHEMICAL SUPPLY INC', amount: 310.50 },
      { id: 'uuid-old-d1', plaid_transaction_id: 'plaid-dup-1', row_hash: 'hash-dup-1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'AD NETWORK', amount: 100.00 },
      { id: 'uuid-old-d2', plaid_transaction_id: 'plaid-dup-2', row_hash: 'hash-dup-2', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'AD NETWORK', amount: 100.00 },
    ];
    const afterSupersede = [
      { id: 'uuid-new-big', plaid_transaction_id: 'plaid-big-1', row_hash: 'hash-big-1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'CHEMICAL SUPPLY LLC #4', amount: 310.50 },
      { id: 'uuid-new-d1', plaid_transaction_id: 'plaid-dup-1', row_hash: 'hash-dup-1', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'AD NETWORK *BILL', amount: 100.00 },
      { id: 'uuid-new-d2', plaid_transaction_id: 'plaid-dup-2', row_hash: 'hash-dup-2', account_label: 'capital-one-card-6646', txn_date: '2026-12-01', description: 'AD NETWORK *BILL', amount: 100.00 },
    ];

    const trigger1 = jest.fn(async () => ({ bellWritten: true }));
    const trigger2 = jest.fn(async () => ({ bellWritten: true }));
    await runCardSpendSpikeAlerts({ database: makeDbReturning(beforeSupersede), now: new Date('2026-12-01T18:00:00Z'), okLabels: new Set(['capital-one-card-6646']), trigger: trigger1 });
    await runCardSpendSpikeAlerts({ database: makeDbReturning(afterSupersede), now: new Date('2026-12-01T19:00:00Z'), okLabels: new Set(['capital-one-card-6646']), trigger: trigger2 });

    expect(trigger1.mock.calls.map((c) => c[2].dedupeKey)).toEqual([
      'card-spend-large:plaid:plaid-big-1',
      'card-spend-dup:plaid:plaid-dup-1:plaid:plaid-dup-2',
    ]);
    expect(trigger2.mock.calls.map((c) => c[2].dedupeKey)).toEqual(trigger1.mock.calls.map((c) => c[2].dedupeKey));
    expect(trigger1.mock.calls.map((c) => c[1].alertKey)).toEqual(trigger1.mock.calls.map((c) => c[2].dedupeKey));
  });

  test('plaid-sync supersedeUnmatchedRow preserves original created_at so corrected rows never re-enter a later daily digest', async () => {
    const { supersedeUnmatchedRow } = require('../services/plaid-sync');
    const firstSeen = new Date('2026-11-30T15:00:00Z');
    const oldRow = {
      id: 'uuid-old',
      account_label: 'capital-one-card-6646',
      account_type: 'card',
      source: 'plaid',
      source_file: null,
      row_hash: 'hash-1',
      plaid_transaction_id: 'plaid-tx-1',
      plaid_account_id: 'acct-1',
      original_description: 'ORIG MERCHANT',
      suggestion: null,
      created_at: firstSeen,
    };
    const inserted = [];
    const trx = jest.fn(() => ({
      where: jest.fn(() => ({
        first: jest.fn(async () => oldRow),
        del: jest.fn(async () => 1),
      })),
      insert: jest.fn((row) => {
        inserted.push(row);
        return { returning: jest.fn(async () => [{ id: 'uuid-new' }]) };
      }),
    }));

    const newId = await supersedeUnmatchedRow(trx, 'uuid-old', {
      txn_date: '2026-11-30',
      amount: 120.00,
      direction: 'debit',
      description: 'UPDATED MERCHANT NAME',
    });
    expect(newId).toBe('uuid-new');
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      plaid_transaction_id: 'plaid-tx-1',
      row_hash: 'hash-1',
      created_at: firstSeen,
    });
  });

  test('redactSensitiveText preserves masked card suffix plus ISO date while still masking real phone numbers next to ISO dates', () => {
    const { redactSensitiveText } = require('../services/notification-triggers').__private;
    expect(redactSensitiveText('CHEMICAL SUPPLY charged $271.89 on ••6646 (2026-12-04).'))
      .toBe('CHEMICAL SUPPLY charged $271.89 on ••6646 (2026-12-04).');
    expect(redactSensitiveText('Two identical $11.17 charges at CLOUD HOST on ••6646 (2026-12-04 & 2026-12-04).'))
      .toBe('Two identical $11.17 charges at CLOUD HOST on ••6646 (2026-12-04 & 2026-12-04).');
    expect(redactSensitiveText('Call 941-555-0142 (2026-12-04)'))
      .toBe('Call ***0142 (2026-12-04)');
    expect(redactSensitiveText('2026-12-04 941-555-0142'))
      .toBe('2026-12-04 ***0142');
    expect(redactSensitiveText('Call +55 11 2026-12-04'))
      .toBe('Call ***1204');
    expect(redactSensitiveText('Call +1 (941) 555-0142 ext 4'))
      .toBe('Call ***0142');
  });
});
