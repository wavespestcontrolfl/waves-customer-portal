// admin-ui-standard: v1
// What every SOP screen is made of: a heading over a card of rows, and the frame of a pop-up.
import React, { useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { Link } from "react-router-dom";
import { gearPicture } from "../schedule/SlideParts";
import SlideRow, { Slide } from "../schedule/SlideRow";
import { Button, CloseButton, Card, Sheet, SheetBody, SheetHeader, UiSurface, cn } from "../ui";

const LINE = "border-t border-hairline border-zinc-200 first:border-t-0";
const ROW = "box-border flex min-h-12 w-full items-center gap-3 border-0 bg-transparent px-4 py-2 text-left text-16 font-medium text-zinc-900 no-underline u-focus-ring";

/** `touch`: the 48 px controls, where a technician works in it. */
export function InfoSheet({ title, note, ariaLabel = title, swipeToClose = true, layer, touch = false, onClose, children }) {
  return (
    <Sheet open layer={layer} swipeToClose={swipeToClose} onClose={onClose} width="lg" ariaLabel={ariaLabel}>
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 break-words text-18 font-medium text-zinc-900">{title}</h2>
          {note && <div className="text-14 text-ink-secondary">{note}</div>}
        </div>
        <CloseButton onClick={onClose} />
      </SheetHeader>
      <SheetBody>
        <UiSurface density={touch ? "touch" : "comfortable"} className="space-y-5 text-16 text-zinc-900">{children}</UiSurface>
      </SheetBody>
    </Sheet>
  );
}

// With no title its one row is its name.
export function RowCard({ title, ordered = false, className, children }) {
  const List = ordered ? "ol" : "ul";
  return (
    <section aria-label={title} className={className}>
      {title && <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">{title}</h3>}
      <Card className="overflow-hidden"><List className="m-0 list-none p-0">{children}</List></Card>
    </section>
  );
}

const NAME = "min-w-0 flex-1 break-words";
const OPENS = "border-0 bg-transparent p-0 text-left text-16 font-medium text-inherit no-underline u-focus-ring";

// What a tap goes to: a link to a file, a link inside the app, a button, or nothing.
function openerOf({ href, to, onOpen, expanded }) {
  if (href) return ["a", { href, target: "_blank", rel: "noopener noreferrer" }];
  if (to) return [Link, { to }];
  // Safari does not focus a tapped button, and what it opens gives focus back on closing.
  const open = (event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(); };
  return onOpen ? ["button", { type: "button", "aria-expanded": expanded, onClick: open }] : [null, null];
}

/** A row that opens something: a page of the app with `to`, a file with `href`, a pop-up, or its own `children` with `expanded`. With
 *  none of them it only names something. It can start with a `picture`, and end in a `value`, as an amount beside its product, or in an
 *  `action` button; then only its name opens it, as no button can hold another one. Anything else goes on the row itself. */
export function OpenRow({ picture, name, note, value, href, to, onOpen, action, expanded, className, children, ...row }) {
  const [Opener, opens] = openerOf({ href, to, onOpen, expanded: action ? undefined : expanded });
  const [Frame, frame] = action || !Opener ? ["div"] : [Opener, opens];
  const text = <>{name}{note && <span className="block text-14 font-normal text-ink-secondary u-nums">{note}</span>}</>;
  return (
    <li className={cn(LINE, className)} {...row}>
      <Frame className={ROW} {...frame}>
        {picture}
        {action && Opener ? <Opener className={cn(NAME, OPENS)} {...opens}>{text}</Opener> : <span className={NAME}>{text}</span>}
        {value && <span className="max-w-[55%] shrink-0 text-balance text-right u-nums">{value}</span>}
        {action}
        {Frame !== "div" && <ChevronRight size={18} aria-hidden className={cn("shrink-0 text-ink-secondary", expanded && "rotate-90")} />}
      </Frame>
      {expanded && children}
    </li>
  );
}

/** Two or more tools that do the same job, in one row that swipes (owner 2026-12-30). Each `tool` is { key, name, photo, note, onOpen }. */
export function EitherRow({ title, tools }) {
  return (
    <li className={cn(LINE, "px-4 py-3")}>
      <SlideRow title={`${title}: use either`}>
        {tools.map((tool) => <Slide key={tool.key} picture={gearPicture(tool)} name={tool.name} note={tool.note} onOpen={tool.onOpen} />)}
      </SlideRow>
    </li>
  );
}

/** The × that takes a row off a list, as its `action`. */
export function TakeOff({ label, onClick }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className="-mr-3 flex h-11 w-11 shrink-0 items-center justify-center border-0 bg-transparent p-0 text-zinc-900 u-focus-ring">
      <X size={18} aria-hidden />
    </button>
  );
}

// Text to take elsewhere, such as a code or a link.
export function CopyText({ text }) {
  const [said, setSaid] = useState("Copy");
  const copy = () => navigator.clipboard.writeText(text).then(() => setSaid("Copied"), () => setSaid("Not copied"));
  return (
    <div className="flex items-center gap-3">
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words font-medium">{text}</span>
      <Button className="shrink-0" onClick={copy}>{said}</Button>
    </div>
  );
}

// Lines of text. No lines: nothing shows. `ordered` numbers them.
export default function SheetRows({ title, lines, ordered = false }) {
  const shown = lines.filter(Boolean);
  if (!shown.length) return null;
  return (
    <RowCard title={title} ordered={ordered}>
      {shown.map((line, i) => (
        <li key={i} className={cn("flex gap-2 px-4 py-3", LINE)}>
          {ordered && <span className="u-nums shrink-0">{`${i + 1}.`}</span>}
          <div className="min-w-0 flex-1 break-words">{line}</div>
        </li>
      ))}
    </RowCard>
  );
}
