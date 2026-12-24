// admin-ui-standard: v1
import React from "react";
import { Button, Card, CardBody, CardHeader, CardTitle, Field, Input, Select, UiSurface } from "../../../components/ui";

const CATEGORIES = [
  { value: "pest-control", label: "Pest Control" },
  { value: "lawn-care", label: "Lawn Care" },
  { value: "termite", label: "Termite" },
  { value: "mosquito", label: "Mosquito" },
  { value: "tree-shrub", label: "Tree & Shrub" },
  { value: "seasonal", label: "Seasonal" },
];

const POST_TYPES = [
  { value: "location", label: "Location" },
  { value: "diagnostic", label: "Diagnostic" },
  { value: "seasonal", label: "Seasonal" },
  { value: "by-grass-type", label: "By Grass Type" },
  { value: "protocol", label: "Protocol" },
  { value: "cost", label: "Cost" },
  { value: "comparison", label: "Comparison" },
  { value: "case-study", label: "Case Study" },
  { value: "decision", label: "Decision" },
];

function dateInputValue(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

const authorOption = ({ slug, name, fdacs_license: license }) => ({
  value: slug,
  label: license ? `${name} (${license})` : name,
});

function SelectField({ label, value, empty = "Select...", options, onChange }) {
  return (
    <Field label={label}>
      <Select value={value || ""} onChange={(event) => onChange(event.target.value)}>
        <option value="">{empty}</option>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </Select>
    </Field>
  );
}

function DateField({ label, value, onChange }) {
  return (
    <Field label={label}>
      <Input type="date" value={dateInputValue(value)} onChange={(event) => onChange(event.target.value || null)} />
    </Field>
  );
}

function ServiceAreas({ areas, selected, onChange }) {
  const toggle = (city) =>
    onChange(selected.includes(city) ? selected.filter((name) => name !== city) : [...selected, city]);
  return (
    <div role="group" aria-labelledby="blog-service-areas" className="grid gap-2">
      <span id="blog-service-areas" className="ui-label">Service areas</span>
      <div className="flex flex-wrap gap-2">
        {areas.map(({ slug, city }) => (
          <Button key={slug} aria-pressed={selected.includes(city)} onClick={() => toggle(city)}>{city}</Button>
        ))}
      </div>
    </div>
  );
}

// These fields drive the Astro frontmatter. `onChange` takes only the fields that changed.
export default function PostByline({ post, authors, serviceAreas, serviceAreaTags, onChange }) {
  const reviewers = authors.filter((author) => author.fdacs_license);
  return (
    <UiSurface>
      <Card>
        <CardHeader><CardTitle>Byline and category</CardTitle></CardHeader>
        <CardBody className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <SelectField label="Author" value={post.author_slug} empty="Select author..."
              options={authors.map(authorOption)} onChange={(value) => onChange({ author_slug: value })} />
            <SelectField label="Technical reviewer" value={post.reviewer_slug} empty="None"
              options={reviewers.map(({ slug, name }) => ({ value: slug, label: name }))}
              onChange={(value) => onChange({ reviewer_slug: value })} />
            <DateField label="Technical review date" value={post.technically_reviewed_at}
              onChange={(value) => onChange({ technically_reviewed_at: value })} />
            <DateField label="Fact-check date" value={post.fact_checked_at}
              onChange={(value) => onChange({ fact_checked_at: value })} />
            <SelectField label="Category" value={post.category} options={CATEGORIES}
              onChange={(value) => onChange({ category: value })} />
            <SelectField label="Post type" value={post.post_type} options={POST_TYPES}
              onChange={(value) => onChange({ post_type: value })} />
            <Field label="Hero image alt text">
              <Input value={post.hero_image_alt || ""} onChange={(event) => onChange({ hero_image_alt: event.target.value })} />
            </Field>
          </div>
          <ServiceAreas areas={serviceAreas} selected={serviceAreaTags}
            onChange={(value) => onChange({ service_areas_tag: value })} />
          <p className="m-0 text-14 text-ink-secondary">
            Publishes to wavespestcontrol.com only. Use service or location pages for the other sites.
          </p>
        </CardBody>
      </Card>
    </UiSurface>
  );
}
