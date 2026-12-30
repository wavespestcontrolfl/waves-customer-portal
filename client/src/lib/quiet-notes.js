// What is left of a line while product warnings are off (components/ProductWarnings.jsx), or "": the part that says how to use a
// product, or that something could not be read.

// "Not for sedge. This is the last Certainty this year.": the first sentence is how to use it, the second a yearly count.
// "St. Augustine" ends no sentence.
const sentencesOf = (note, keep) => note.split(" · ").map((part) => part.split(/(?<=\.)\s+(?!Augustine)/).filter(keep).join(" ")).filter(Boolean).join(" · ");
export const withoutYearly = (note) => sentencesOf(note, (sentence) => !/\byear/i.test(sentence));

// A check that did not run (its history did not load, or it needs an amount, an area or a number on file), or the weather's own.
export const isUnread = (text) => /could not be|unavailable|did ?n[o’']?t load|(?:can|cannot) be checked|needed to check|(?:limit|rate) on file|not yet verified|spray check|weather review|earlier applications? not counted|is not on this visit/i.test(text || "");
export const unreadOnly = (text) => sentencesOf(text, isUnread);

// Of a product's grass notes (server config/grass-notes.js, lawn-product-grass-warnings.js), only what it may be mixed with and the heat.
const isMixing = (text) => /\bmix(?:ed|ing)? (?:it )?with|tank[- ]mix|pair with|2\(ee\)|surfactant|°F/i.test(text);
export const mixingOnly = (note) => sentencesOf(note, isMixing);
export const mixingOrUnread = (note) => sentencesOf(note, (sentence) => isMixing(sentence) || isUnread(sentence));

// The one wrong-grass line that shows on a visit too (owner 2026-12-30): Celsius and Blindside on a lawn recorded as Bahia, with what to
// use instead. The words are the server's (config/grass-notes.js). A patch of Bahia in another lawn is not this: Three-Way is not for St. Augustine.
const NOT_ON_BAHIA = "Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.";
export const bahiaStop = (name, onBahia) => (onBahia && /\b(?:celsius|blindside)\b/i.test(name || "") ? NOT_ON_BAHIA : "");

// The lawn spot notes (server lawn-treatment-guide.js, lawn-weed-mix.js) open with where take-all goes or when the surfactant stays
// out, or are a limit that could not be read. A yearly limit or its replacement is the rest.
const LAWN_NOTE = /^(?:Take-all is treated .*|Take-all area on file: [^.]*\.|(?:Leave the surfactant|Surfactant left) out[^.]*\.|The (?:weed-spray )?limits could not be checked\..*)/;
export const withoutLimit = (note) => note.match(LAWN_NOTE)?.[0] || "";

// Why an add-on's rate is not filled in (server area-addon-governed-rate.js): not that the grass is wrong for it.
export const withoutGrass = (reason) => (/ and the grass /.test(reason) ? "" : reason);
