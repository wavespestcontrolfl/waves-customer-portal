// What is left of a line while product warnings are off (components/ProductWarnings.jsx), or "": the part that says how to use a
// product, or that something could not be read.

// "Not for sedge. This is the last Certainty this year.": the first sentence is how to use it, the second a yearly count.
export const withoutYearly = (note) => note.split(/(?<=\.)\s+/).filter((sentence) => !/\byear/i.test(sentence)).join(" ");

// The lawn spot notes (server lawn-treatment-guide.js, lawn-weed-mix.js) open with where take-all goes or when the surfactant stays
// out, or are a limit that could not be read. A yearly limit or its replacement is the rest.
const LAWN_NOTE = /^(?:Take-all is treated .*|Take-all area on file: [^.]*\.|(?:Leave the surfactant|Surfactant left) out[^.]*\.|The (?:weed-spray )?limits could not be checked\..*)/;
export const withoutLimit = (note) => note.match(LAWN_NOTE)?.[0] || "";

// Why an add-on's rate is not filled in (server area-addon-governed-rate.js): not that the grass is wrong for it.
export const withoutGrass = (reason) => (/ and the grass /.test(reason) ? "" : reason);
