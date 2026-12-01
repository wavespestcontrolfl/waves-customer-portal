// Unit tests for reusable print technician slots (owner 2026-12-01, "build slots"):
// pure slot extraction, paid/GBP precedence, piece eligibility, and migration seed audit checks.

const {
  normalizeSlotCode,
  attributionFromLead,
  extractPrintSlotFromLead,
} = require('../services/print-tech-slots');
const migration = require('../models/migrations/20261201230000_print_tech_slots');

const HUB = 'https://www.wavespestcontrol.com';

describe('normalizeSlotCode', () => {
  test('accepts lowercase alphanumeric, dash and underscore slot codes (2-31 chars)', () => {
    expect(normalizeSlotCode('tech2')).toBe('tech2');
    expect(normalizeSlotCode(' Tech3 ')).toBe('tech3');
    expect(normalizeSlotCode('slot_2-a')).toBe('slot_2-a');
  });

  test('rejects blank, single-char, digit-start, spaces, or injection shapes', () => {
    for (const bad of ['', ' ', 'a', '2tech', 'tech 2', 'tech2;drop', '../tech2', null, undefined, 42]) {
      expect(normalizeSlotCode(bad)).toBeNull();
    }
  });
});

describe('extractPrintSlotFromLead', () => {
  test('extracts slot from public-quote extracted_data.utm shape for business_card, door_hanger, tech_badge', () => {
    for (const [source, label] of [
      ['business_card', 'Business card'],
      ['door_hanger', 'Door hanger'],
      ['tech_badge', 'Tech badge'],
    ]) {
      const res = extractPrintSlotFromLead({
        extracted_data: {
          landing_url: `${HUB}/quote/?utm_source=${source}&utm_content=tech2`,
          utm: { source, content: 'Tech2' },
        },
      });
      expect(res).toEqual({ slotCode: 'tech2', sourceKey: source, sourceLabel: label });
    }
  });

  test('extracts slot from lead-webhook extracted_data.attribution.utm shape (string or object)', () => {
    const res = extractPrintSlotFromLead({
      extracted_data: JSON.stringify({
        attribution: {
          landingUrl: `${HUB}/quote/?utm_source=door_hanger&utm_content=tech3`,
          utm: { source: 'door_hanger', medium: 'print', content: 'tech3' },
        },
      }),
    });
    expect(res).toEqual({ slotCode: 'tech3', sourceKey: 'door_hanger', sourceLabel: 'Door hanger' });
  });

  test('ignores yard_sign, new_home_postcard, and unknown print_other sources', () => {
    expect(extractPrintSlotFromLead({
      extracted_data: { utm: { source: 'yard_sign', medium: 'print', content: 'tech2' } },
    })).toBeNull();
    expect(extractPrintSlotFromLead({
      extracted_data: { utm: { source: 'new_home_postcard', medium: 'print', content: 'tech2' } },
    })).toBeNull();
    expect(extractPrintSlotFromLead({
      extracted_data: { utm: { source: 'flyer', medium: 'print', content: 'tech2' } },
    })).toBeNull();
  });

  test('paid click ids (column or extracted_data), GBP, and persisted non-offline source_evidence beat print tags', () => {
    const base = { utm: { source: 'business_card', content: 'tech2' } };
    expect(extractPrintSlotFromLead({ gclid: 'g-1', extracted_data: base })).toBeNull();
    expect(extractPrintSlotFromLead({ fbclid: 'fb-1', extracted_data: base })).toBeNull();
    expect(extractPrintSlotFromLead({ extracted_data: { ...base, clickIds: { wbraid: 'w-1' } } })).toBeNull();
    expect(extractPrintSlotFromLead({
      extracted_data: { ...base, referrer: 'https://www.google.com/maps/place/waves' },
    })).toBeNull();
    // Persisted google_business evidence beats stale print UTMs even when referrer is absent
    expect(extractPrintSlotFromLead({
      extracted_data: {
        attribution: { utm: { source: 'business_card', content: 'tech2' } },
        source_evidence: { kind: 'google_business', label: 'Google Maps', basis: 'Observed a Google Maps referral.' },
      },
    })).toBeNull();
    // Persisted offline evidence (print piece) still allows print slot extraction
    expect(extractPrintSlotFromLead({
      extracted_data: {
        attribution: { utm: { source: 'business_card', content: 'tech2' } },
        source_evidence: { kind: 'offline', label: 'Business card', basis: 'Observed the campaign tag printed on a Waves card, sign or mailer link.' },
      },
    })).toEqual({ slotCode: 'tech2', sourceKey: 'business_card', sourceLabel: 'Business card' });
  });

  test('lead-webhook persists attribution.referrer in webhookStageBase so Maps referrals keep precedence', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../routes/lead-webhook.js'), 'utf8');
    const stageIdx = src.indexOf('const webhookStageBase = {');
    const stageBlock = src.slice(stageIdx, stageIdx + 900);
    expect(stageBlock).toContain('referrer: intake.referrer,');
  });

  test('returns null when utm_content is missing or malformed', () => {
    expect(extractPrintSlotFromLead({ extracted_data: { utm: { source: 'business_card' } } })).toBeNull();
    expect(extractPrintSlotFromLead({ extracted_data: { utm: { source: 'business_card', content: '999' } } })).toBeNull();
    expect(attributionFromLead(null)).toBeNull();
  });
});

describe('migration 20261201230000_print_tech_slots — seed and rollback guards', () => {
  let audit;
  beforeEach(() => {
    audit = jest.spyOn(require('../services/audit-log'), 'recordAuditEvent').mockResolvedValue('audit-id');
  });
  afterEach(() => audit.mockRestore());

  test('seeds door_hanger and tech_badge with audit actions <= 96 chars', async () => {
    const insertedSources = [];
    const insertedSlots = [];
    const tablesCreated = [];
    const knex = (table) => ({
      where: () => ({ first: async () => null }),
      insert: (row) => {
        if (table === 'lead_sources') {
          return { returning: async () => { insertedSources.push(row); return [{ id: `id-${row.source_type}`, name: row.name }]; } };
        }
        return {
          onConflict: () => ({
            ignore: async () => { insertedSlots.push(row); },
          }),
        };
      },
    });
    knex.raw = jest.fn().mockResolvedValue({ rows: [{ n: 0 }] });
    knex.fn = { now: () => 'NOW()' };
    knex.schema = {
      hasTable: async (t) => ['lead_sources', 'audit_log', 'estimates', 'technicians'].includes(t),
      hasColumn: async () => true,
      createTable: async (name, cb) => {
        tablesCreated.push(name);
        const col = () => ({
          primary: () => col(), notNullable: () => col(), nullable: () => col(),
          unique: () => col(), defaultTo: () => col(), references: () => col(),
          inTable: () => col(), onDelete: () => col(),
        });
        cb({
          string: col, uuid: col, date: col, timestamp: col,
          unique: () => {}, index: () => {},
        });
      },
    };

    await migration.up(knex);
    expect(insertedSources.map((r) => r.source_type)).toEqual(['door_hanger', 'tech_badge']);
    expect(insertedSlots.map((s) => s.slot_code)).toEqual(['tech2', 'tech3']);
    expect(tablesCreated).toEqual(['print_tech_slots', 'print_tech_slot_assignments']);
    expect(audit).toHaveBeenCalledTimes(2);
    for (const [call] of audit.mock.calls) {
      expect(call.action.length).toBeLessThanOrEqual(96);
    }
  });
});
