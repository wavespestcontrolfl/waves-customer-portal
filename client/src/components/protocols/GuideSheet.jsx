// admin-ui-standard: v1
// A how-to guide or the field rules of one kind of visit, in the rows of every other SOP pop-up (owner 2026-12-24). The words are the
// owner's own article. The numbers are the server's, each with how it was found, and are never typed into the words.
import React from "react";
import { ADMIN_ARTICLE_TEXT, ADMIN_ARTICLE_THEME, withoutRepeatedTitle } from "../../pages/admin/knowledge-base/config";
import { markdownSections } from "../SafeMarkdown";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";
import { folded } from "./sopGroups";

// The words in the colour of every other row.
const STYLE = { ...ADMIN_ARTICLE_THEME, "--safe-md-navy": "currentcolor", "--safe-md-ink": "currentcolor" };
const LINES = ["lawn", "tree_shrub", "pest", "termite", "rodent", "mosquito"];
// An article names its service line among its tags. One that names none is for every visit, so it shows on All.
const lineOf = (tags) => tags.map((tag) => tag.toLowerCase().replace(/\W+/g, "_")).find((tag) => LINES.includes(tag)) || "general";

const guideSheet = (guide, line) => {
  const { content, tags = [], numbers: { rows = [], notes = [] } = {} } = guide;
  const text = folded([content, ...tags, ...rows.flatMap(({ label, cautions }) => [label, ...cautions]), ...notes]);
  return { id: guide.id, group: "Guides", line, name: guide.title.replace(/ — Field Judgment Rules$/, ""), text, guide };
};

/** The server's answer as sheets: the lawn how-to guides, then the field rules. */
export const guideSheets = ({ guides = [], articles = [] }) => [
  ...guides.map((guide) => guideSheet(guide, "lawn")),
  ...articles.map((guide) => guideSheet(guide, lineOf(guide.tags))),
];

function Numbers({ heading, rows, notes }) {
  return <>
    <RowCard title={heading}>
      {!rows.length && <OpenRow name="No numbers on file. Ask Adam." />}
      {rows.map(({ label, value, detail, basis, cautions }, i) => (
        <OpenRow key={i} name={label} value={value} note={[[detail, basis].filter(Boolean).join(". "), ...cautions].map((line) => <span key={line} className="block">{line}</span>)} />
      ))}
    </RowCard>
    <SheetRows title="Notes" lines={notes} />
  </>;
}

export default function GuideBody({ title, content, numbers, photos = [] }) {
  return (
    <div className={`space-y-5 ${ADMIN_ARTICLE_TEXT}`} style={STYLE}>
      {markdownSections(withoutRepeatedTitle(content, title)).map(([heading, points], i) => (points.length
        ? <SheetRows key={i} title={heading || undefined} lines={points} />
        : <h3 key={i} className="m-0 text-18 font-medium text-zinc-900">{heading}</h3>))}
      {numbers && <Numbers {...numbers} />}
      {photos.map(({ id, photoUrl, caption }) => (
        <figure key={id} className="m-0">
          <img src={photoUrl} alt={caption || title} loading="lazy" className="block max-h-[420px] max-w-full rounded-[14px]" />
          {caption && <figcaption className="mt-2">{caption}</figcaption>}
        </figure>
      ))}
    </div>
  );
}
