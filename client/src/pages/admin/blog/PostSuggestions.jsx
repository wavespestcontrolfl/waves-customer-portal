// admin-ui-standard: v1
import React, { useState } from "react";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";

function Suggestion({ label, children }) {
  return (
    <div className="grid gap-1">
      <dt className="ui-label">{label}</dt>
      <dd className="m-0 grid gap-1 text-14 text-ink-primary [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

// Stored on the post by the server's SEO review. Apply fills in the draft's
// description and keyword; staff make the other changes by hand.
export default function PostSuggestions({ suggestions, onApply }) {
  const [applied, setApplied] = useState(false);
  if (!suggestions || suggestions.parse_error) return null;
  const improvements = suggestions.seo_improvements || [];
  const links = suggestions.missing_internal_links || [];
  return (
    <UiSurface>
      <Card>
        <CardHeader><CardTitle>SEO suggestions</CardTitle></CardHeader>
        <CardBody className="grid gap-4">
          <dl className="m-0 grid gap-4">
            {suggestions.suggested_title && <Suggestion label="Title">{suggestions.suggested_title}</Suggestion>}
            {suggestions.suggested_meta && <Suggestion label="Meta description">{suggestions.suggested_meta}</Suggestion>}
            {suggestions.suggested_keyword && <Suggestion label="Keyword">{suggestions.suggested_keyword}</Suggestion>}
            {improvements.length > 0 && (
              <Suggestion label="Improvements">
                {improvements.map((improvement, index) => <span key={index}>{improvement}</span>)}
              </Suggestion>
            )}
            {links.length > 0 && (
              <Suggestion label="Links to add">
                {links.map((link, index) => <span key={index}>“{link.anchor_text}” to {link.url}</span>)}
              </Suggestion>
            )}
            {suggestions.estimated_new_score > 0 && (
              <Suggestion label="Estimated SEO score">{suggestions.estimated_new_score} of 100</Suggestion>
            )}
          </dl>
          <p className="m-0 text-14 text-ink-secondary">
            Apply copies the description and keyword into this draft. Save to keep them.
          </p>
          <Button
            className="justify-self-start"
            onClick={() => {
              onApply();
              setApplied(true);
            }}
          >
            Apply
          </Button>
          {applied && <ActionFeedback>Applied</ActionFeedback>}
        </CardBody>
      </Card>
    </UiSurface>
  );
}
