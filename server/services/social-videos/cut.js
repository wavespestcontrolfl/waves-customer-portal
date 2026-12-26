'use strict';
// What to keep of a clip, and the words on screen. Pure: times in seconds in, times in seconds out.
//
// `words` are { text, start, end } on the clip. `planCut` drops the ums and every pause longer than MAX_PAUSE, and
// moves the words onto the shorter video. `captionScript` draws the headline and the captions as one ASS script.
const MAX_PAUSE = 0.6;
// Left on each side of a cut, so no word is clipped.
const PAD = 0.12;
const FILLER = /^(u+h+m*|u+m+|e+r+m*|h+m+|m{2,})$/i;
const letters = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');

const isFiller = (word) => FILLER.test(letters(word.text));

function planCut(words) {
  const fillers = words.filter((word) => word.text && isFiller(word));
  // How far a word's part reaches: PAD on each side, but never into an um.
  const from = (word) => Math.max(word.start - PAD, ...fillers.filter((um) => um.start < word.start).map((um) => Math.min(um.end, word.start)));
  const until = (word) => Math.min(word.end + PAD, ...fillers.filter((um) => um.end > word.end).map((um) => Math.max(um.start, word.end)));
  const fillerBetween = (before, after) => fillers.some((um) => um.start < after.start && um.end > before.end);
  const spoken = words
    .filter((word) => word.text && word.end > word.start && !isFiller(word))
    .sort((a, b) => a.start - b.start);
  const keep = [];
  const placed = [];
  let dropped = 0;
  for (const word of spoken) {
    const last = keep.at(-1);
    if (last && word.start - last.lastWord.end <= MAX_PAUSE && !fillerBetween(last.lastWord, word)) {
      last.end = until(word);
    } else {
      const start = Math.max(last?.end || 0, from(word));
      dropped += start - (last?.end || 0);
      keep.push({ start, end: until(word) });
    }
    keep.at(-1).lastWord = word;
    placed.push({ text: word.text, start: word.start - dropped, end: word.end - dropped });
  }
  return { keep: keep.map(({ start, end }) => ({ start, end })), words: placed, seconds: keep.reduce((sum, part) => sum + part.end - part.start, 0) };
}

const LINE_CHARS = 18;
const GROUP_CHARS = 2 * LINE_CHARS;
const HEADLINE_SECONDS = 2.5;

// Up to two short lines on screen at a time; a sentence end or a cut pause starts the next.
function captionGroups(words) {
  const groups = [];
  let length = Infinity;
  for (const word of words) {
    if (length + word.text.length + 1 > GROUP_CHARS || /[.?!]$/.test(groups.at(-1).at(-1).text)) {
      groups.push([]);
      length = 0;
    }
    groups.at(-1).push(word);
    length += word.text.length + 1;
  }
  return groups;
}

// ASS reads { } as commands and \ as an escape.
const plain = (text) => text.replace(/[{}\\\r\n]/g, ' ');
const assTime = (seconds) => {
  const hundredths = Math.max(0, Math.round(seconds * 100));
  const two = (n) => String(n).padStart(2, '0');
  return `${Math.floor(hundredths / 360000)}:${two(Math.floor(hundredths / 6000) % 60)}:${two(Math.floor(hundredths / 100) % 60)}.${two(hundredths % 100)}`;
};

// What goes before each word: nothing, a space, or a new line.
function wordBreaks(texts, limit) {
  let length = 0;
  return texts.map((text, i) => {
    if (i > 0 && length + 1 + text.length <= limit) {
      length += 1 + text.length;
      return ' ';
    }
    length = text.length;
    return i ? '\\N' : '';
  });
}

// ASS colors are &HAABBGGRR: Waves yellow #FFD700 and navy #04395E.
const YELLOW = '&H0000D7FF';
const NAVY = '&H005E3904';
const WHITE = '&H00FFFFFF';
const HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Headline,Montserrat,80,${NAVY},${NAVY},${YELLOW},${YELLOW},-1,0,0,0,100,100,0,0,4,0,28,8,80,80,260,1
Style: Caption,Montserrat,76,${WHITE},${WHITE},${NAVY},${NAVY},-1,0,0,0,100,100,0,0,1,7,0,2,80,80,520,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

function captionLines(group, nextStart) {
  const breaks = wordBreaks(group.map((word) => word.text), LINE_CHARS);
  return group.map((word, i) => {
    const end = group[i + 1]?.start ?? Math.min(nextStart, word.end + MAX_PAUSE);
    const text = group.map((each, n) => `${breaks[n]}${n === i ? `{\\c${YELLOW}&}${plain(each.text)}{\\c${WHITE}&}` : plain(each.text)}`).join('');
    return `Dialogue: 0,${assTime(word.start)},${assTime(end)},Caption,,0,0,0,,${text}`;
  });
}

function captionScript({ words, headline }) {
  const groups = captionGroups(words);
  const captions = groups.flatMap((group, i) => captionLines(group, groups[i + 1]?.[0].start ?? Infinity));
  const title = plain(headline || '').split(/\s+/).filter(Boolean);
  // Two lines of about the same length read better than a long one and a leftover word.
  const breaks = wordBreaks(title, Math.max(14, Math.ceil(title.join(' ').length / 2) + 2));
  const top = title.length ? [`Dialogue: 1,${assTime(0)},${assTime(HEADLINE_SECONDS)},Headline,,0,0,0,,${title.map((word, i) => breaks[i] + word).join('')}`] : [];
  return [HEADER, ...top, ...captions, ''].join('\n');
}

module.exports = { planCut, captionScript };
