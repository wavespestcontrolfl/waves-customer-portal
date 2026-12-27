// What is left of a line while product warnings are off (components/ProductWarnings.jsx), or "": the part that says how to use a
// product, or that something could not be read.

// "Not for sedge. This is the last Certainty this year.": the first sentence is how to use it, the second a yearly count.
const sentencesOf = (note, keep) => note.split(/(?<=\.)\s+/).filter(keep).join(" ");
export const withoutYearly = (note) => sentencesOf(note, (sentence) => !/\byear/i.test(sentence));

// Of a yearly limit's line (server product-card-facts.js, useYearUse.js, taurus-yearly-limit.js), only that it could not be read.
export const unreadOnly = (alert) => sentencesOf(alert, (sentence) => /could not be|count is unavailable/i.test(sentence));

// Of a product's grass notes (server/config/grass-notes.js), only what it may be mixed with.
export const mixingOnly = (note) => sentencesOf(note, (sentence) => /\bmix(?:ed)? (?:it )?with/i.test(sentence));

// The lawn spot notes (server lawn-treatment-guide.js, lawn-weed-mix.js) open with where take-all goes or when the surfactant stays
// out, or are a limit that could not be read. A yearly limit or its replacement is the rest.
const LAWN_NOTE = /^(?:Take-all is treated .*|Take-all area on file: [^.]*\.|(?:Leave the surfactant|Surfactant left) out[^.]*\.|The (?:weed-spray )?limits could not be checked\..*)/;
export const withoutLimit = (note) => note.match(LAWN_NOTE)?.[0] || "";

// Why an add-on's rate is not filled in (server area-addon-governed-rate.js): not that the grass is wrong for it.
export const withoutGrass = (reason) => (/ and the grass /.test(reason) ? "" : reason);
