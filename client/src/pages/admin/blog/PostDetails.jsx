// admin-ui-standard: v1
import React, { useState } from "react";
import { Badge, Card, CardBody, CardHeader, CardTitle, Field, Input, Select, Textarea, UiSurface } from "../../../components/ui";

const TAGS = [
  "Ants", "Bed Bugs", "Cockroaches", "Fleas", "Flying Insects", "Insects", "Lawn Care",
  "Lawn Pests", "Mosquitoes", "Pest Control", "Rodents", "Spiders", "Termites",
];
const META_MIN = 115;
const META_MAX = 160;
const WORDS_PER_MINUTE = 250;

const sentenceCase = (value) => {
  const text = String(value || "").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function MetaLength({ length }) {
  const offTarget = length > 0 && (length < META_MIN || length > META_MAX);
  return (
    <span className={offTarget ? "text-alert-fg" : undefined}>
      {length} characters. Aim for {META_MIN} to {META_MAX}.
    </span>
  );
}

// `onChange` takes only the fields that changed: the editor merges them, so a
// response that lands while staff type never puts an older value back.
export function PostBasics({ post, onChange }) {
  const meta = post.meta_description || "";
  // The stored topic stays a choice: the data holds topics this list never had,
  // and a select without the stored value shows "Select tag..." for a tagged post.
  const [storedTag] = useState(post.tag);
  const tags = !storedTag || TAGS.includes(storedTag) ? TAGS : [storedTag, ...TAGS];
  return (
    <UiSurface>
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Details</CardTitle>
          <Badge data-qa="blog-status">{sentenceCase(post.status)}</Badge>
        </CardHeader>
        <CardBody className="grid gap-4">
          <Field label="Title">
            <Input value={post.title || ""} onChange={(event) => onChange({ title: event.target.value })} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Keyword">
              <Input value={post.keyword || ""} onChange={(event) => onChange({ keyword: event.target.value })} />
            </Field>
            <Field label="City">
              <Input value={post.city || ""} readOnly className="!bg-transparent !text-[var(--text-secondary)]" />
            </Field>
            <Field label="Tag">
              <Select value={post.tag || ""} onChange={(event) => onChange({ tag: event.target.value })}>
                <option value="">Select tag...</option>
                {tags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="Meta description" help={<MetaLength length={meta.length} />}>
            <Input value={meta} onChange={(event) => onChange({ meta_description: event.target.value })} />
          </Field>
        </CardBody>
      </Card>
    </UiSurface>
  );
}

function ContentFacts({ content, score }) {
  const words = content.split(/\s+/).filter(Boolean).length;
  return (
    <p className="u-nums m-0 flex flex-wrap gap-x-4 text-14 text-ink-secondary">
      <span>{words} words</span>
      <span>{Math.ceil(words / WORDS_PER_MINUTE)} min read</span>
      {score != null && (
        <span className={score > 0 && score < 50 ? "font-medium text-alert-fg" : undefined}>SEO {score} of 100</span>
      )}
    </p>
  );
}

export function PostContent({ post, onChange }) {
  // A body that had text keeps its box once the text is cleared, so new text can be typed or pasted in.
  const [hadBody] = useState(Boolean(post.content));
  return (
    <UiSurface>
      <Card>
        <CardHeader><CardTitle>Content</CardTitle></CardHeader>
        <CardBody className="grid gap-4">
          {post.featured_image_url ? (
            <img
              src={post.featured_image_url}
              alt="Featured"
              className="max-h-[300px] w-full rounded-md border-hairline border-zinc-200 object-cover"
            />
          ) : (
            <p className="m-0 text-14 text-[var(--waves-tint-warn-ink)]">
              No hero image on file. Attach a real field photo or licensed pest photo in a site PR.
            </p>
          )}
          {hadBody || post.content ? (
            <>
              <Textarea
                aria-label="Post content"
                value={post.content || ""}
                onChange={(event) => onChange({ content: event.target.value })}
                rows={18}
              />
              <ContentFacts content={post.content || ""} score={post.seo_score} />
            </>
          ) : (
            <p className="m-0 py-8 text-center text-14 text-ink-secondary">
              No content yet. New posts come from Autopilot; this one has no body to edit or publish.
            </p>
          )}
        </CardBody>
      </Card>
    </UiSurface>
  );
}
