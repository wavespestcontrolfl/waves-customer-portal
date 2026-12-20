/**
 * Past service reports — the staff archive behind Schedule → Reports.
 *
 *   GET /api/admin/report-archive?search=&offset=
 *
 * READ-ONLY. Lists completed visits that have a customer service report,
 * newest first, searchable by customer, address, phone and service.
 *
 * Technicians see EVERY customer's reports here, not only their own recent
 * jobs (owner 2026-12-20) — this list deliberately does not apply
 * technician-visit-scope. It returns the report link only; the report page
 * itself decides what a staff viewer sees and never counts a staff read as a
 * customer view.
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { applyListSearch } = require('../services/list-search-sql');
const { stampedLine2Sql } = require('../services/stamped-address');
const { dateOnlyString } = require('../utils/date-only');

router.use(adminAuthenticate, requireTechOrAdmin);

const PAGE_SIZE = 25;
const ADDRESS_LINE1 = 'COALESCE(scheduled_services.service_address_line1, customers.address_line1)';
const ADDRESS_CITY = 'COALESCE(scheduled_services.service_address_city, customers.city)';
const ADDRESS_ZIP = 'COALESCE(scheduled_services.service_address_zip, customers.zip)';

function serializeReport(row) {
  return {
    id: row.id,
    serviceDate: dateOnlyString(row.service_date),
    serviceType: row.service_type,
    customerName: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.company_name || 'Customer',
    address: [row.address_line1, row.city].filter(Boolean).join(', '),
    reportUrl: `/report/${row.report_view_token}`,
  };
}

router.get('/', async (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const query = applyListSearch(
      db('service_records')
        .join('customers', 'customers.id', 'service_records.customer_id')
        .leftJoin('scheduled_services', 'scheduled_services.id', 'service_records.scheduled_service_id')
        .where('service_records.status', 'completed')
        .whereNotNull('service_records.report_view_token'),
      req.query.search,
      {
        nameExprs: ['customers.first_name', 'customers.last_name', 'customers.company_name'],
        textExprs: [
          'customers.first_name', 'customers.last_name', 'customers.company_name',
          "CONCAT_WS(' ', customers.first_name, customers.last_name)",
          'service_records.service_type', ADDRESS_LINE1, ADDRESS_CITY, ADDRESS_ZIP,
          stampedLine2Sql('scheduled_services', 'customers'),
        ],
        phoneExprs: ['customers.phone'],
      },
    );
    const rows = await query
      .orderBy('service_records.service_date', 'desc')
      .orderBy('service_records.created_at', 'desc')
      .orderBy('service_records.id', 'desc')
      .limit(PAGE_SIZE + 1)
      .offset(offset)
      .select(
        'service_records.id as id', 'service_records.service_date as service_date',
        'service_records.service_type as service_type', 'service_records.report_view_token as report_view_token',
        'customers.first_name as first_name', 'customers.last_name as last_name', 'customers.company_name as company_name',
        db.raw(`${ADDRESS_LINE1} as address_line1`), db.raw(`${ADDRESS_CITY} as city`),
      );
    res.json({ reports: rows.slice(0, PAGE_SIZE).map(serializeReport), hasMore: rows.length > PAGE_SIZE });
  } catch (err) {
    logger.error(`[report-archive] list failed: ${err.message}`);
    next(err);
  }
});

module.exports = router;
