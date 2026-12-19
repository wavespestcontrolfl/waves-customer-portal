'use strict';

/**
 * Per-invoice deposit allocation ledger and deterministic legacy FIFO reconstruction.
 * Shared by estimate-deposits.js (void restoration) and payroll-commission.js (commission attribution)
 * so both paths always agree on which estimate_deposits row funded each invoice.
 */
const { COLLECTED_DEPOSITS, depositApplications } = require('./payment-refund-facts');
const RESTORABLE_STATUSES = ['received', 'credited'];

function reconstructLegacyDepositAllocations(depositRows, invoiceNeeds, recordedByInvoice = new Map()) {
  const byInvoice = new Map();
  const reservedByDep = new Map();
  const reservedByInv = new Map();
  for (const [invoiceId, slices] of recordedByInvoice) {
    for (const s of slices) {
      reservedByDep.set(s.depositId, (reservedByDep.get(s.depositId) || 0n) + s.sliceCents);
      reservedByInv.set(invoiceId, (reservedByInv.get(invoiceId) || 0n) + s.sliceCents);
    }
  }
  const remDep = depositRows.map((d) => {
    const used = reservedByDep.get(d.id) || 0n;
    return {
      id: d.id,
      appliedCents: d.appliedCents,
      creditedInvoiceId: d.creditedInvoiceId || null,
      rem: d.appliedCents > used ? d.appliedCents - used : 0n,
    };
  });
  const remInv = invoiceNeeds.map((item) => {
    const used = reservedByInv.get(item.invoiceId) || 0n;
    return { invoiceId: item.invoiceId, cents: item.cents, rem: item.cents > used ? item.cents - used : 0n };
  });
  const addSlice = (invoiceId, depositId, take) => {
    if (!byInvoice.has(invoiceId)) byInvoice.set(invoiceId, []);
    byInvoice.get(invoiceId).push({ depositId, sliceCents: take });
  };
  // Pure oldest-first FIFO matching consumeDepositCredit (created_at ASC, id ASC) — never shortcut on
  // credited_invoice_id since split consumption stamps only the final consuming invoice.
  for (const inv of remInv) {
    for (const d of remDep) {
      if (inv.rem <= 0n) break;
      if (d.rem <= 0n) continue;
      const take = d.rem < inv.rem ? d.rem : inv.rem;
      d.rem -= take;
      inv.rem -= take;
      addSlice(inv.invoiceId, d.id, take);
    }
  }
  return byInvoice;
}

async function applyDepositRestore(trx, row, giveCents) {
  const creditedCents = Math.round(Number(row.credited_amount || 0) * 100);
  const updatedCount = await trx('estimate_deposits')
    .where({ id: row.id, status: row.status, credited_amount: row.credited_amount })
    .update({
      credited_amount: (creditedCents - giveCents) / 100,
      ...(row.status === 'credited' ? { status: 'received', credited_invoice_id: null } : {}),
      updated_at: trx.fn.now(),
    });
  return updatedCount ? giveCents : 0;
}

async function restoreRecordedAllocations(trx, invoiceId, estimateId, requestedCents) {
  if (!invoiceId) return { recordedTotal: 0, restoredCents: 0 };
  const allocs = await trx('estimate_deposit_allocations')
    .where({ invoice_id: invoiceId, estimate_id: estimateId })
    .orderBy('created_at', 'desc')
    .select('id', 'deposit_id', 'allocated_cents');
  if (!allocs.length) return { recordedTotal: 0, restoredCents: 0 };
  const recordedTotal = allocs.reduce((sum, a) => sum + (Number(a.allocated_cents) || 0), 0);
  let restoredCents = 0;
  let remainingCents = requestedCents;
  for (const alloc of allocs) {
    if (remainingCents <= 0) break;
    const row = await trx('estimate_deposits')
      .where({ id: alloc.deposit_id })
      .whereIn('status', ['received', 'credited'])
      .first('id', 'status', 'credited_amount');
    if (!row) continue;
    const creditedCents = Math.round(Number(row.credited_amount || 0) * 100);
    const allocCents = Number(alloc.allocated_cents) || 0;
    const giveCents = Math.min(creditedCents, allocCents, remainingCents);
    if (giveCents <= 0) continue;
    const done = await applyDepositRestore(trx, row, giveCents);
    if (!done) continue;
    if (done >= allocCents) {
      await trx('estimate_deposit_allocations').where({ id: alloc.id }).del();
    } else {
      await trx('estimate_deposit_allocations').where({ id: alloc.id }).update({ allocated_cents: allocCents - done });
    }
    restoredCents += done;
    remainingCents -= done;
  }
  return { recordedTotal, restoredCents };
}

function timestampMs(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 0 : value.getTime();
  const parsed = Date.parse(value || '');
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareCreatedAsc(a, b) {
  const diff = timestampMs(a.created_at) - timestampMs(b.created_at);
  if (diff !== 0) return diff;
  return String(a.id).localeCompare(String(b.id));
}

function parseInvoiceLineItems(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function resolveLegacyRestoreSlices(trx, invoice, estimateId, depositRows, reservedRows) {
  if (!invoice?.id) return { reconstructed: false, slices: [] };
  const estRow = await trx('estimates').where({ id: estimateId }).first('customer_id');
  const customerIds = [...new Set([
    invoice.customer_id,
    estRow?.customer_id,
    ...depositRows.map((r) => r.customer_id),
  ].filter(Boolean))];
  if (!customerIds.length) return { reconstructed: false, slices: [] };
  const invRows = await trx('invoices')
    .where(function matchLegacy() {
      this.whereIn('customer_id', customerIds).whereNotIn('status', ['void', 'cancelled']);
      this.orWhere({ id: invoice.id });
    })
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'status', 'notes', 'line_items', 'created_at');
  const estKey = String(estimateId).toLowerCase();
  const invoiceNeeds = (invRows || [])
    .map((inv) => ({
      invoiceId: inv.id,
      cents: depositApplications({ ...inv, line_items: parseInvoiceLineItems(inv.line_items) }).get(estKey) || 0n,
    }))
    .filter((n) => n.cents > 0n);
  if (!invoiceNeeds.some((n) => n.invoiceId === invoice.id)) return { reconstructed: false, slices: [] };
  const recordedByInvoice = new Map();
  for (const r of reservedRows || []) {
    const list = recordedByInvoice.get(r.invoice_id) || [];
    list.push({ depositId: r.deposit_id, sliceCents: BigInt(r.allocated_cents || 0) });
    recordedByInvoice.set(r.invoice_id, list);
  }
  const fifoDeps = [...depositRows].sort(compareCreatedAsc).map((r) => ({
    id: r.id,
    appliedCents: BigInt(Math.round(Number(r.credited_amount || 0) * 100)),
    creditedInvoiceId: r.credited_invoice_id || null,
  }));
  const map = reconstructLegacyDepositAllocations(fifoDeps, invoiceNeeds, recordedByInvoice);
  return { reconstructed: true, slices: map.get(invoice.id) || [] };
}

async function restoreLegacyDeposits(trx, invoice, estimateId, requestedCents) {
  let remainingCents = requestedCents;
  const reservedRows = await trx('estimate_deposit_allocations')
    .where({ estimate_id: estimateId })
    .select('deposit_id', 'invoice_id', 'allocated_cents');
  const reservedByDeposit = new Map();
  for (const r of reservedRows || []) {
    reservedByDeposit.set(r.deposit_id, (reservedByDeposit.get(r.deposit_id) || 0) + (Number(r.allocated_cents) || 0));
  }
  const rows = await trx('estimate_deposits')
    .where({ estimate_id: estimateId })
    .whereIn('status', COLLECTED_DEPOSITS)
    .orderBy('updated_at', 'desc')
    .select('id', 'customer_id', 'status', 'credited_amount', 'credited_invoice_id', 'created_at');
  const { reconstructed, slices } = await resolveLegacyRestoreSlices(trx, invoice, estimateId, rows, reservedRows);
  const byId = new Map(rows.map((r) => [r.id, r]));
  // When reconstruction ran, strictly restore ONLY slices belonging to this invoice (an empty match
  // restores $0 and trips the void shortfall guard rather than releasing another invoice's deposit).
  const plan = reconstructed
    ? slices
      .map((s) => ({ row: byId.get(s.depositId), capCents: Number(s.sliceCents) }))
      .filter((x) => x.row && RESTORABLE_STATUSES.includes(x.row.status))
    : rows.filter((row) => RESTORABLE_STATUSES.includes(row.status)).map((row) => ({ row, capCents: remainingCents }));
  for (const { row, capCents } of plan) {
    if (remainingCents <= 0) break;
    const creditedCents = Math.round(Number(row.credited_amount || 0) * 100);
    const unreservedCents = Math.max(0, creditedCents - (reservedByDeposit.get(row.id) || 0));
    const giveCents = Math.min(unreservedCents, capCents, remainingCents);
    if (giveCents <= 0) continue;
    remainingCents -= await applyDepositRestore(trx, row, giveCents);
  }
  return requestedCents - remainingCents;
}

module.exports = {
  reconstructLegacyDepositAllocations,
  restoreRecordedAllocations,
  restoreLegacyDeposits,
};
