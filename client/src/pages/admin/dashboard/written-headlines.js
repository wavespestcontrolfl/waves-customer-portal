// admin-ui-standard: v1
// The headlines a model wrote this morning (server/services/dashboard-reader.js). One is used only while its chart shows the very
// numbers it was written from; the fixed rule's own headline stands everywhere else. Pure: no React, no fetches.
const partOf = (feed, path) => path.split(".").reduce((value, key) => value?.[key], feed);
const sameNumbers = (feed, basis) => Object.entries(basis).every(([path, was]) => JSON.stringify(partOf(feed, path)) === was);

export function withWritten(cards, feeds) {
  const written = feeds.chartHeadlines?.headlines || {};
  return cards.map((card) => ({
    ...card,
    slides: card.slides.map((slide) => {
      const line = written[`${card.id}.${slide.name}`];
      return line && !slide.state && sameNumbers(feeds[line.feed], line.basis) ? { ...slide, say: line.say } : slide;
    }),
  }));
}
