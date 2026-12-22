'use strict';

const knex = require('knex');
const { applyListSearch, extractListSearchUnits } = require('../services/list-search-sql');

const pg = knex({ client: 'pg' });

afterAll(async () => {
  await pg.destroy();
});

describe('list-search-sql (PR 3 daily lists)', () => {
  test('drops the closing punctuation dictation adds, and keeps an initial', () => {
    const words = (q) => extractListSearchUnits(q).units.map((u) => u.text);
    expect(words('Miramar.')).toEqual(['Miramar']);
    expect(words('Jane Smith?')).toEqual(['Jane', 'Smith']);
    expect(words('Smith J.')).toEqual(['Smith', 'J.']);
    expect(words('jane@example.com.')).toEqual(['jane@example.com']);
  });

  test('extracts clean token-AND units, preserves invoice/email tokens, strips iOS bidi chars, and normalizes US phone spans', () => {
    expect(extractListSearchUnits('  Jane\u200B  O\u2019Neill  ')).toEqual({
      cleaned: "Jane O'Neill",
      phoneOnlyDigits: '',
      units: [
        { text: 'Jane', phoneDigits: '' },
        { text: "O'Neill", phoneDigits: '' },
      ],
    });
    expect(extractListSearchUnits('+1 (941) 555-0100')).toEqual({
      cleaned: '+1 (941) 555-0100',
      phoneOnlyDigits: '9415550100',
      units: [{ text: '+1 (941) 555-0100', phoneDigits: '9415550100' }],
    });
    expect(extractListSearchUnits('Smith, (941) 555-0199')).toEqual({
      cleaned: 'Smith, (941) 555-0199',
      phoneOnlyDigits: '',
      units: [
        { text: '(941) 555-0199', phoneDigits: '9415550199' },
        { text: 'Smith', phoneDigits: '' },
      ],
    });
    expect(extractListSearchUnits('INV-2026-0042 bob@example.com')).toEqual({
      cleaned: 'INV-2026-0042 bob@example.com',
      phoneOnlyDigits: '',
      units: [
        { text: 'INV-2026-0042', phoneDigits: '' },
        { text: 'bob@example.com', phoneDigits: '' },
      ],
    });
    expect(extractListSearchUnits('Estimate 001')).toEqual({
      cleaned: 'Estimate 001',
      phoneOnlyDigits: '',
      units: [
        { text: 'Estimate', phoneDigits: '' },
        { text: '001', phoneDigits: '' },
      ],
    });
  });

  test('escapes SQL LIKE wildcards and builds token-AND across text and digit-stripped phone expressions', () => {
    const compiled = applyListSearch(pg('invoices').leftJoin('customers', 'invoices.customer_id', 'customers.id'), '50%_off 941-555-0100', {
      textExprs: ['invoices.invoice_number', 'invoices.title', 'customers.first_name', 'customers.last_name'],
      phoneExprs: ['customers.phone'],
    }).toSQL();

    expect(compiled.sql).toContain("ESCAPE '\\'");
    expect(compiled.sql).toContain("regexp_replace(COALESCE(customers.phone, ''), '[^0-9]', '', 'g') LIKE ? ESCAPE '\\'");
    expect(compiled.bindings).toContain('%50\\%\\_off%');
    expect(compiled.bindings).toContain('%9415550100%');
  });

  test('supports pure E.164/formatted phone search across multiple phone columns', () => {
    const compiled = applyListSearch(pg('call_log as cl').leftJoin('customers as c', 'cl.customer_id', 'c.id'), '+1 (941) 555-0199', {
      textExprs: ['c.first_name', 'cl.from_phone', 'cl.to_phone'],
      phoneExprs: ['cl.from_phone', 'cl.to_phone', 'c.phone'],
    }).toSQL();

    expect(compiled.sql).toContain("regexp_replace(COALESCE(cl.from_phone, ''), '[^0-9]', '', 'g') LIKE ? ESCAPE '\\'");
    expect(compiled.sql).toContain("regexp_replace(COALESCE(cl.to_phone, ''), '[^0-9]', '', 'g') LIKE ? ESCAPE '\\'");
    expect(compiled.sql).toContain("regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') LIKE ? ESCAPE '\\'");
    expect(compiled.bindings).toContain('%9415550199%');
  });

  test('supports Schedule add-on EXISTS unit clauses and Leads anyColumnValues', () => {
    const schedSql = applyListSearch(pg('scheduled_services'), 'jane termite', {
      textExprs: ['customers.first_name', 'scheduled_services.service_type'],
      phoneExprs: ['customers.phone'],
      unitExistsSqls: [
        "EXISTS (SELECT 1 FROM scheduled_service_addons ssa WHERE ssa.scheduled_service_id = scheduled_services.id AND ssa.service_name ILIKE ? ESCAPE '\\')",
      ],
    }).toSQL();
    expect(schedSql.sql).toContain('EXISTS (SELECT 1 FROM scheduled_service_addons ssa');
    expect(schedSql.bindings).toContain('%jane%');
    expect(schedSql.bindings).toContain('%termite%');

    const leadSql = applyListSearch(pg('leads'), 'waveguard', {
      textExprs: ['leads.first_name', 'leads.service_interest'],
      phoneExprs: ['leads.phone'],
      anyColumnValues: { col: 'leads.service_interest', values: ['wg_gold'] },
    }).toSQL();
    expect(leadSql.sql).toContain('leads.service_interest = ANY(?::text[])');
    expect(leadSql.bindings).toContainEqual(['wg_gold']);
  });

  test('leaves query untouched on blank or invisible-only input', () => {
    const base = pg('google_reviews').select('*');
    const after = applyListSearch(base.clone(), '  \u200B\uFEFF  ', {
      textExprs: ['google_reviews.reviewer_name'],
    });
    expect(after.toSQL().sql).toBe(base.toSQL().sql);
    expect(after.toSQL().bindings).toEqual(base.toSQL().bindings);
  });

  test('preserves punctuation-only queries as literal filters and normalizes stored curly apostrophes', () => {
    const punct = applyListSearch(pg('call_log'), ',', {
      textExprs: ['call_log.transcription'],
    }).toSQL();
    expect(punct.sql).toContain('ILIKE ?');
    expect(punct.bindings).toEqual(['%,%']);

    const curly = applyListSearch(pg('customers'), 'O\u2019Neill', {
      textExprs: ['customers.last_name'],
    }).toSQL();
    expect(curly.sql).toContain('translate(COALESCE(customers.last_name::text');
    expect(curly.bindings).toEqual(["%O'Neill%"]);
  });

  test('scopes 1-2 letter tokens in digit-free multi-word queries to distinct name words while preserving whole-phrase matches', () => {
    const initSql = applyListSearch(pg('scheduled_services'), 'Joren c', {
      nameExprs: ['customers.first_name', 'customers.last_name', 'customers.company_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'scheduled_services.service_type', 'customers.address_line1'],
      unitExistsSqls: [
        "EXISTS (SELECT 1 FROM scheduled_service_addons ssa WHERE ssa.scheduled_service_id = scheduled_services.id AND ssa.service_name ILIKE ? ESCAPE '\\')",
      ],
    }).toSQL();
    expect(initSql.bindings).toContain('%Joren%');
    expect(initSql.bindings).toContain('\\mJoren[[:alnum:]]*[^[:alnum:]]+.*\\mc');
    expect(initSql.bindings).toContain('\\mc[[:alnum:]]*[^[:alnum:]]+.*\\mJoren');
    expect(initSql.bindings).not.toContain('%c%');

    // Same-field token matching preserves non-adjacent body phrases ("call me" in "please call or text me")
    // while requiring distinct words so "Chris C" cannot match a message saying "Chris" alone.
    const phraseSms = applyListSearch(pg('messages'), 'call me', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'messages.body'],
    }).toSQL();
    expect(phraseSms.bindings).toContain('%call me%');
    expect(phraseSms.bindings).toContain('\\mcall[[:alnum:]]*[^[:alnum:]]+.*\\mme');

    const phraseStreet = applyListSearch(pg('scheduled_services'), 'Main St', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'customers.address_line1'],
    }).toSQL();
    expect(phraseStreet.bindings).toContain('%Main St%');

    // Standalone "C." stays literal; dotted initial in multi-word name ("Joren C.") normalizes to "C"
    expect(extractListSearchUnits('C.').units).toEqual([{ text: 'C.', phoneDigits: '' }]);
    const dottedSql = applyListSearch(pg('scheduled_services'), 'Joren C.', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'scheduled_services.service_type'],
    }).toSQL();
    expect(dottedSql.bindings).toContain('\\mJoren[[:alnum:]]*[^[:alnum:]]+.*\\mC');

    // Mixed service + short surname ("pest Li") allows non-name anchor alongside name-word-start short token
    const mixedServiceSql = applyListSearch(pg('scheduled_services'), 'pest Li', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'scheduled_services.service_type'],
    }).toSQL();
    expect(mixedServiceSql.sql).toContain('NOT (');
    expect(mixedServiceSql.bindings).toContain('\\mpest');
    expect(mixedServiceSql.bindings).toContain('\\mLi');

    // Same-field token matching excludes email columns so "Chris C" cannot match "chris@example.com"
    const invoiceEmailSql = applyListSearch(pg('invoices'), 'Chris C', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'customers.email', 'invoices.title'],
    }).toSQL();
    expect(invoiceEmailSql.sql).not.toMatch(/customers\.email::text[^?]*~\*/);
    expect(invoiceEmailSql.sql).toMatch(/invoices\.title::text[^?]*~\*/);

    // Compound surnames ("De La Cruz" -> "Delacruz-Smith") match separator-insensitively on name columns,
    // while 1-char initials ("Ann A") exclude first_name from compact matching so "Anna Smith" is not matched.
    const compoundSql = applyListSearch(pg('invoices'), 'De La Cruz', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'invoices.title'],
    }).toSQL();
    expect(compoundSql.bindings).toContain('%delacruz%');

    const annInitialSql = applyListSearch(pg('invoices'), 'Ann A', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'invoices.title'],
    }).toSQL();
    expect(annInitialSql.sql).not.toContain("regexp_replace(lower(COALESCE(customers.first_name::text, '')), '[^[:alnum:]]+', '', 'g') LIKE ?");

    // Separate nameGroups (Reviews: reviewer_name vs linked customer name) never concatenate across both
    const reviewSql = applyListSearch(pg('google_reviews'), 'Chris C', {
      nameGroups: [['google_reviews.reviewer_name'], ['customers.first_name', 'customers.last_name']],
      textExprs: ['google_reviews.reviewer_name', 'customers.first_name', 'customers.last_name'],
    }).toSQL();
    expect(reviewSql.sql).toContain("CONCAT_WS(' ', COALESCE(google_reviews.reviewer_name::text, ''))");
    expect(reviewSql.sql).toContain("CONCAT_WS(' ', COALESCE(customers.first_name::text, ''), COALESCE(customers.last_name::text, ''))");

    // 2-letter surname prefix ("Joren cr") stays on distinct name words (never matches "Synthetic Creek Pl")
    const twoChar = applyListSearch(pg('scheduled_services'), 'Joren cr', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'customers.address_line1'],
    }).toSQL();
    expect(twoChar.bindings).toContain('%Joren%');
    expect(twoChar.bindings).toContain('\\mJoren[[:alnum:]]*[^[:alnum:]]+.*\\mcr');
    expect(twoChar.bindings).not.toContain('%cr%');

    // Digit-containing street addresses ("100 78th St E") still search all textExprs
    const addr = applyListSearch(pg('scheduled_services'), '100 78th St E', {
      nameExprs: ['customers.first_name', 'customers.last_name'],
      textExprs: ['customers.first_name', 'customers.last_name', 'customers.address_line1'],
    }).toSQL();
    expect(addr.bindings).toContain('%St%');
    expect(addr.bindings).toContain('%E%');
    expect(addr.bindings).not.toContain('\\mSt');
  });
});
