// The visit and project forms ask the product list for `?fields=form`. A column a form starts to read must join
// FORM_CATALOG_FIELDS, or the form would read nothing from it and say nothing.
const fs = require('node:fs');
const path = require('node:path');

const SKIP = !process.env.DATABASE_URL;
const root = path.join(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const SENT = read('server/routes/admin-dispatch.js').match(/FORM_CATALOG_FIELDS = \[([\s\S]*?)\]/)[1].match(/[a-z_0-9]+/g);
const FORMS = ['components/tech', 'components/schedule', 'lib', 'hooks', 'pages/admin/SchedulePage.jsx', 'pages/admin/ProjectsPage.jsx'];
// Names other records have too, or that only a comment says.
const SHARED_NAMES = ['created_at', 'updated_at', 'manufacturer'];

const filesIn = (target) => (fs.statSync(path.join(root, target)).isFile()
  ? [target]
  : fs.readdirSync(path.join(root, target)).flatMap((name) => filesIn(path.join(target, name))));
const sources = () => FORMS.flatMap((place) => filesIn(path.join('client/src', place)))
  .filter((file) => /\.jsx?$/.test(file) && !/\.test\.jsx?$/.test(file));

(SKIP ? describe.skip : describe)('the product columns the forms are sent', () => {
  const database = SKIP ? null : require('knex')({ client: 'pg', connection: process.env.DATABASE_URL });
  let columns;
  beforeAll(async () => { columns = Object.keys(await database('products_catalog').columnInfo()); });
  afterAll(() => database.destroy());

  test('every one is a real column', () => {
    expect(SENT.filter((name) => !columns.includes(name))).toEqual([]);
  });

  test('no form names a product column it is not sent', () => {
    const unsent = columns.filter((name) => !SENT.includes(name) && !SHARED_NAMES.includes(name));
    const named = sources().flatMap((file) => {
      const words = new Set(read(file).match(/\w+/g));
      return unsent.filter((name) => words.has(name)).map((name) => `${name} in ${file}`);
    });
    expect(named).toEqual([]);
  });
});
