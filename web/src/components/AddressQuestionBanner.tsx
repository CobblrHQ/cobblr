// Asks whether this account has an unanswered address question, and loads the
// question itself only then: it shows to few people, once, and every page's
// first load would carry it otherwise (budget:first-load).

import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { api } from "../lib/api";
import { useAuth } from "../auth/AuthContext";

const AddressQuestion = lazy(() => import("./AddressQuestion").then((m) => ({ default: m.AddressQuestion })));

export function AddressQuestionBanner() {
  const { user } = useAuth();
  const q = useQuery({ queryKey: ["address-question", user?.id], queryFn: () => api.addressQuestion(), enabled: !!user, staleTime: 60_000 });
  if (!user || !q.data?.question) return null;
  return (
    <Suspense fallback={null}>
      <AddressQuestion sentence={q.data.question.sentence} canAnswer={!!q.data.can_answer} />
    </Suspense>
  );
}
