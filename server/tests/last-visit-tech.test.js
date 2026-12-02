jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const logger = require('../services/logger');
const { lastVisitTechRelation, sameTechAsLastVisit } = require('../services/last-visit-tech');

function makeFakeConn({ lastRow = null, priorWithSameTechRow = null, throwError = null } = {}) {
  const calls = [];
  const conn = jest.fn(() => {
    let whereObj = null;
    const chain = {
      where: jest.fn((arg) => {
        whereObj = arg;
        return chain;
      }),
      whereNot: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      first: jest.fn(async () => {
        calls.push(whereObj);
        if (throwError) throw throwError;
        if (whereObj && Object.prototype.hasOwnProperty.call(whereObj, 'technician_id')) {
          return priorWithSameTechRow;
        }
        return lastRow;
      }),
    };
    return chain;
  });
  conn.calls = calls;
  return conn;
}

describe('lastVisitTechRelation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('returns sameAsLastVisit=true and isNewTechForCustomer=false when last completed visit had the same tech', async () => {
    const conn = makeFakeConn({ lastRow: { technician_id: 'tech-2' } });
    const result = await lastVisitTechRelation(
      { id: 'svc-3', customer_id: 'cust-1', technician_id: 'tech-2', is_recurring: true },
      conn,
    );
    expect(result).toEqual({ sameAsLastVisit: true, isNewTechForCustomer: false });
    expect(conn.calls).toHaveLength(1);
    expect(await sameTechAsLastVisit(
      { id: 'svc-3', customer_id: 'cust-1', technician_id: 'tech-2', is_recurring: true },
      conn,
    )).toBe(true);
  });

  test('returns isNewTechForCustomer=true only on a recurring handoff when assigned tech has no prior completed visit', async () => {
    const conn = makeFakeConn({ lastRow: { technician_id: 'tech-1' }, priorWithSameTechRow: null });
    const result = await lastVisitTechRelation(
      { id: 'svc-4', customer_id: 'cust-1', technician_id: 'tech-2', is_recurring: true },
      conn,
    );
    expect(result).toEqual({ sameAsLastVisit: false, isNewTechForCustomer: true });
    expect(conn.calls).toHaveLength(2);
  });

  test('returns isNewTechForCustomer=false when returning to a tech who completed an earlier visit for this customer', async () => {
    const conn = makeFakeConn({
      lastRow: { technician_id: 'tech-1' },
      priorWithSameTechRow: { id: 'svc-1' },
    });
    const result = await lastVisitTechRelation(
      { id: 'svc-5', customer_id: 'cust-1', technician_id: 'tech-2', is_recurring: true },
      conn,
    );
    expect(result).toEqual({ sameAsLastVisit: false, isNewTechForCustomer: false });
  });

  test('returns both false on a customer first-ever visit (no prior completed visits)', async () => {
    const conn = makeFakeConn({ lastRow: null });
    const result = await lastVisitTechRelation(
      { id: 'svc-1', customer_id: 'cust-1', technician_id: 'tech-2', is_recurring: true },
      conn,
    );
    expect(result).toEqual({ sameAsLastVisit: false, isNewTechForCustomer: false });
  });

  test('returns both false for non-recurring visits or missing technician/customer ids without querying', async () => {
    const conn = makeFakeConn({ lastRow: { technician_id: 'tech-1' } });
    expect(await lastVisitTechRelation({ id: 's1', customer_id: 'c1', technician_id: 't2', is_recurring: false }, conn))
      .toEqual({ sameAsLastVisit: false, isNewTechForCustomer: false });
    expect(await lastVisitTechRelation({ id: 's2', customer_id: 'c1', technician_id: null, is_recurring: true }, conn))
      .toEqual({ sameAsLastVisit: false, isNewTechForCustomer: false });
    expect(await lastVisitTechRelation({ id: 's3', customer_id: null, technician_id: 't2', is_recurring: true }, conn))
      .toEqual({ sameAsLastVisit: false, isNewTechForCustomer: false });
    expect(conn.calls).toHaveLength(0);
  });

  test('fails closed to false on database errors', async () => {
    const conn = makeFakeConn({ throwError: new Error('connection lost') });
    const result = await lastVisitTechRelation(
      { id: 'svc-err', customer_id: 'cust-1', technician_id: 'tech-2', is_recurring: true },
      conn,
    );
    expect(result).toEqual({ sameAsLastVisit: false, isNewTechForCustomer: false });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('svc-err'));
  });
});
