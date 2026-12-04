'use strict';

const mockSelect = jest.fn();
const mockOrderBy = jest.fn();
const mockUpdate = jest.fn();
const mockWhereNot = jest.fn();
const mockWhereNotNull = jest.fn();
const mockWhere = jest.fn();
const mockDb = jest.fn(() => ({ where: mockWhere }));
mockDb.fn = { now: () => 'NOW()' };
const mockAddByStaff = jest.fn();

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/access-code-capture', () => ({ addByStaff: (...args) => mockAddByStaff(...args) }));

const { portalToolsFor, executeToolCall } = require('../services/ai-assistant/tools');

describe('portal chat update_access_code tool', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdate.mockResolvedValue(1);
    mockWhereNot.mockReturnValue({ update: mockUpdate });
    mockWhereNotNull.mockReturnValue({ whereNot: mockWhereNot });
    mockWhere.mockReturnValue({ orderBy: mockOrderBy, whereNotNull: mockWhereNotNull });
    mockOrderBy.mockReturnValue({ orderBy: mockOrderBy, select: mockSelect });
  });

  test('is included in portalToolsFor and requires authenticated customer context', async () => {
    expect(portalToolsFor({}).map((t) => t.name)).toContain('update_access_code');
    const unauth = await executeToolCall('update_access_code', { code_type: 'neighborhood_gate', code: '#4821' }, null);
    expect(unauth).toEqual({ error: 'Authenticated customer context required' });
    expect(mockAddByStaff).not.toHaveBeenCalled();
  });

  test('saves a valid code on a single-home account', async () => {
    mockSelect.mockResolvedValue([{ id: 'prop-1', address_line1: '100 Palm Way', city: 'Sarasota' }]);
    mockAddByStaff.mockResolvedValue({ ok: true, row: { id: 'code-1' } });
    const out = await executeToolCall('update_access_code', { code_type: 'lockbox', code: '1973' }, 'cust-1');
    expect(mockAddByStaff).toHaveBeenCalledWith(mockDb, {
      customerId: 'cust-1',
      propertyId: 'prop-1',
      kind: 'lockbox',
      life: 'standing',
      code: '1973',
      adminUserId: null,
    });
    expect(out).toEqual({
      updated: true,
      already_on_file: false,
      code_type: 'lockbox',
      label: 'lockbox',
      address: '100 Palm Way, Sarasota',
    });
  });

  test('asks which home when customer has multiple active properties and no property_id is given', async () => {
    mockSelect.mockResolvedValue([
      { id: 'prop-1', address_line1: '100 Palm Way', city: 'Sarasota' },
      { id: 'prop-2', address_line1: '421 Spring Ave', city: 'Anna Maria' },
    ]);
    const out = await executeToolCall('update_access_code', { code_type: 'neighborhood_gate', code: '#4821' }, 'cust-1');
    expect(out).toMatchObject({
      updated: false,
      needs_property: true,
      properties: [
        { id: 'prop-1', address: '100 Palm Way, Sarasota' },
        { id: 'prop-2', address: '421 Spring Ave, Anna Maria' },
      ],
    });
    expect(mockAddByStaff).not.toHaveBeenCalled();
  });

  test('saves to the chosen property on a multi-home account', async () => {
    mockSelect.mockResolvedValue([
      { id: 'prop-1', address_line1: '100 Palm Way', city: 'Sarasota' },
      { id: 'prop-2', address_line1: '421 Spring Ave', city: 'Anna Maria' },
    ]);
    mockAddByStaff.mockResolvedValue({ ok: true, row: { id: 'code-2' } });
    const out = await executeToolCall('update_access_code', { code_type: 'neighborhood_gate', code: '#4821', property_id: 'prop-2' }, 'cust-1');
    expect(mockAddByStaff).toHaveBeenCalledWith(mockDb, expect.objectContaining({
      customerId: 'cust-1',
      propertyId: 'prop-2',
      kind: 'neighborhood_gate',
      code: '#4821',
    }));
    expect(out).toMatchObject({ updated: true, address: '421 Spring Ave, Anna Maria' });
  });

  test('rejects invalid code types and blank or malformed codes', async () => {
    expect(await executeToolCall('update_access_code', { code_type: 'invalid', code: '1234' }, 'cust-1'))
      .toEqual({ updated: false, error: 'Unsupported code type.' });
    expect(await executeToolCall('update_access_code', { code_type: 'lockbox', code: '   ' }, 'cust-1'))
      .toMatchObject({ updated: false });
    expect(await executeToolCall('update_access_code', { code_type: 'lockbox', code: '12\n34' }, 'cust-1'))
      .toMatchObject({ updated: false });
    expect(mockAddByStaff).not.toHaveBeenCalled();
  });
});
