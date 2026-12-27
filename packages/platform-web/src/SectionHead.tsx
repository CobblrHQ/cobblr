// The line over a section of a page: its words on the left, its controls on
// the right. One line where both fit, two where they do not.
//
// Written by hand it was a flex row that could not wrap. Print updates' Discord
// line grew from one button to three, and at 200% text the three, held side by
// side, made a 393 px phone page 455 px wide (#9869). Here the words keep a
// 10rem floor, so larger text sends the controls under them before either is
// squeezed, and the controls wrap among themselves.
//
// A page's own title is CollectionHeader's; this is for the sections under it.
import type { ReactNode } from "react";

export interface SectionHeadProps {
  /** The section's words: its name, and what it is for. */
  title: ReactNode;
  /** The section's controls. Falsy draws the words alone. */
  actions?: ReactNode;
  className?: string;
}

export function SectionHead({ title, actions, className = "" }: SectionHeadProps) {
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 ${className}`} data-section-head="">
      <div className="min-w-0 flex-1 basis-40">{title}</div>
      {actions ? <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1">{actions}</div> : null}
    </div>
  );
}
