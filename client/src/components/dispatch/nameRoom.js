// admin-ui-standard: v1
// Where a technician's name stands on Board's map: under their photo, or over it when the words of a stop are there. In pixels of the map.
const WORLD = 256;
const PHOTO = 20; // from its middle to its edge
const NAME = { height: 28, wide: 9, room: 20 };
const WORDS = { height: 32, wide: 8, room: 28, away: 14, most: 190 };

function pixelOf({ lat, lng }, zoom) {
  const scale = WORLD * 2 ** zoom;
  const north = Math.sin((lat * Math.PI) / 180);
  return { x: (lng / 360) * scale, y: (0.5 - Math.log((1 + north) / (1 - north)) / (4 * Math.PI)) * scale };
}

function wordsBox({ at, text, left }, zoom) {
  const { x, y } = pixelOf(at, zoom);
  const width = Math.min(WORDS.most, text.length * WORDS.wide + WORDS.room);
  const from = left ? x - WORDS.away - width : x + WORDS.away;
  return { x: from, right: from + width, y: y - WORDS.height / 2, bottom: y + WORDS.height / 2 };
}

function nameBox({ at, name }, zoom, over) {
  const { x, y } = pixelOf(at, zoom);
  const half = (name.length * NAME.wide + NAME.room) / 2;
  const top = over ? y - PHOTO - NAME.height : y + PHOTO;
  return { x: x - half, right: x + half, y: top, bottom: top + NAME.height };
}

const meet = (a, b) => a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;

/** `person`: { at, name }. `words`: [{ at, text, left }], where `left` is that they stand to the left of their stop. */
export function nameGoesOver(person, words, zoom) {
  const boxes = words.map((word) => wordsBox(word, zoom));
  const covers = (over) => boxes.filter((box) => meet(nameBox(person, zoom, over), box)).length;
  return covers(true) < covers(false);
}
