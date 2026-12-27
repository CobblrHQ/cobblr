// A viewer's own shell carries the app player with it, so it loads for a viewer
// only: named statically in AppLayout it put 90 KB on everybody's first page.
//
// A plain lazy(), not lazyShellHost: this is the page itself, not an extra. If
// its file is gone after an update, the app must reload, never show nothing.
import { lazy, Suspense } from "react";
import { BootScrim } from "./BootScrim";

const Shell = lazy(() => import("./ViewerWorkspace").then((m) => ({ default: m.ViewerWorkspace })));

export function ViewerWorkspace({ activeSlug }: { activeSlug: string }) {
  return (
    <Suspense fallback={<BootScrim />}>
      <Shell activeSlug={activeSlug} />
    </Suspense>
  );
}
