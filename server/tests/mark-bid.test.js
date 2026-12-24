// Reads a SiteOne price sheet from its text layout. Item names, numbers and prices are made up.
const { parseBidText } = require('../services/price-scan/mark-bid');

const HEAD = `                                   Bid
Created    Quote# Due Date Expected Award Date Expiration Date 1 Main St
11/02/2026 9000001 12/02/2026           12/02/2026            12/02/2026
Line                                                                         Unit Extended
           Item #                     Item Desc                     Qty UOM
 #                                                                           Price  Price
`;
const TAIL = '\n                                        Subtotal: $ 1,280.00\nQuoted price is for material only. 9 EA 1.00 1.00';
const PAGE_1 = ` 1 ZX-1-NLA       Zorvex Liquid Herbicide 2.5 gal. Jug                    0   EA 1,296.418     0.00
                 Quillmark Post Emergent Herbicide 8 oz.
 2 QM2           Item Note:                                               2   EA   31.619    63.24
                 replacement for Zorvex, 3 in stock
 3 104-20        Quillmark Bait 25 lb.                                    1   EA 1,200.005 1,200.01`;
const PAGE_2 = `                 Quillmark 8-2-12 Palm Fertilizer 100% Poly
 4 510268                                                                 1   BG   16.750    16.75
                 Granular 50 lb. Bag
 5 Sequester     Use 13-0-0`;
const bid = (text) => parseBidText(text);

test('reads every line with its name, note, unit price and the day the prices end', () => {
  const read = bid(`${HEAD}${PAGE_1}\n\f${PAGE_2}${TAIL}`);
  expect(read).toMatchObject({ number: '9000001', createdOn: '2026-11-02', expiresOn: '2026-12-02' });
  expect(read.lines).toEqual([
    { lineNo: 1, itemNumber: 'ZX-1-NLA', title: 'Zorvex Liquid Herbicide 2.5 gal. Jug', note: null, quantity: 0, uom: 'EA', unitPrice: 1296.418, extended: 0, noLongerSold: true },
    { lineNo: 2, itemNumber: 'QM2', title: 'Quillmark Post Emergent Herbicide 8 oz.', note: 'replacement for Zorvex, 3 in stock', quantity: 2, uom: 'EA', unitPrice: 31.619, extended: 63.24, noLongerSold: false },
    { lineNo: 3, itemNumber: '104-20', title: 'Quillmark Bait 25 lb.', note: null, quantity: 1, uom: 'EA', unitPrice: 1200.005, extended: 1200.01, noLongerSold: false },
    { lineNo: 4, itemNumber: '510268', title: 'Quillmark 8-2-12 Palm Fertilizer 100% Poly Granular 50 lb. Bag', note: null, quantity: 1, uom: 'BG', unitPrice: 16.75, extended: 16.75, noLongerSold: false },
    { lineNo: 5, itemNumber: 'Sequester', title: 'Use 13-0-0', note: null, quantity: null, uom: null, unitPrice: null, extended: 0, noLongerSold: false },
  ]);
});

test('a sheet whose lines do not add up, or a file that is not a sheet, is refused', () => {
  expect(() => bid(`${HEAD}${PAGE_1}${TAIL}`)).toThrow('add up to 1263.25, not its subtotal 1,280.00');
  expect(() => bid(`${HEAD}${PAGE_1.replace('31.619', '30.000')}\n\f${PAGE_2}${TAIL}`)).toThrow('line 2 does not multiply out');
  expect(() => bid(`${HEAD}${PAGE_1.replace('31.619', '0.000')}\n\f${PAGE_2}${TAIL}`)).toThrow('line 2 does not multiply out');
  expect(() => bid('Invoice 1234567')).toThrow('not a SiteOne bid');
});
