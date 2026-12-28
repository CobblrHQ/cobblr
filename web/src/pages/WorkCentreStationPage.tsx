import { BuildsApi, WorkCentreStation } from "@cobblr/builds/ui";
import { useParams } from "react-router-dom";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { getToken } from "../lib/api";
import { ScanOneSheet } from "../components/ScanOneSheet";
import { SkipToContent } from "../components/a11y/shell-landmarks";
export function WorkCentreStationPage() {
  const { activeSlug: slug } = useActiveOrg();
  const { centre = "" } = useParams();
  return <div className="min-h-screen bg-surface text-content"><SkipToContent /><WorkCentreStation key={`${slug}:${centre}`} slug={slug} centre={centre} api={new BuildsApi(slug, getToken)} camera={(onCode, onClose) => <ScanOneSheet open title="Scan a badge or a traveler" onCode={onCode} onClose={onClose} />} /></div>;
}
