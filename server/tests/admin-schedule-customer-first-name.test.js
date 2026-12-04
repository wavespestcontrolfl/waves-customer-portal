const fs = require('fs');
const path = require('path');
const { visitPremiseFields } = require('../routes/admin-schedule');

describe('admin-schedule customerFirstName payload contract', () => {
  test('visitPremiseFields carries trimmed customers.first_name and null when missing or unlinked', () => {
    expect(visitPremiseFields({ first_name: 'Avery', customer_phone: '+19415550101' }).customerFirstName).toBe('Avery');
    expect(visitPremiseFields({ first_name: '  Mary Ann  ', customer_phone: '+19415550101' }).customerFirstName).toBe('Mary Ann');
    expect(visitPremiseFields({ first_name: '   ', customer_phone: '+19415550101' }).customerFirstName).toBeNull();
    expect(visitPremiseFields({ first_name: null, customer_phone: '+19415550101' }).customerFirstName).toBeNull();
    expect(visitPremiseFields({ customer_phone: '+19415550101' }).customerFirstName).toBeNull();
  });

  test('both day (GET /) and week (GET /week) schedule routes select customers.first_name and spread visitPremiseFields', () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');
    const dayStart = src.indexOf("router.get('/', async");
    const weekStart = src.indexOf("router.get('/week', async");
    const monthStart = src.indexOf("router.get('/month', async");
    expect(dayStart).toBeGreaterThan(-1);
    expect(weekStart).toBeGreaterThan(dayStart);
    expect(monthStart).toBeGreaterThan(weekStart);

    const dayBlock = src.slice(dayStart, weekStart);
    const weekBlock = src.slice(weekStart, monthStart);

    expect(dayBlock).toContain("'customers.first_name'");
    expect(dayBlock).toContain('...visitPremiseFields(s)');
    expect(weekBlock).toContain("'customers.first_name'");
    expect(weekBlock).toContain('...visitPremiseFields(s)');
  });
});
