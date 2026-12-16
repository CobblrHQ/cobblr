// Sign in again on an EXISTING Bambu connection: the connect wizard's steps in a
// modal, whose success replaces the token on the same connection (#9882).
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Modal } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "../lib/api";
import { BambuConnectWizard } from "./BambuConnectWizard";

/** The account the connection was made with: the one Sign in again must use. */
export function BambuSignInAgainModal({ connectionId, label, onClose }: { connectionId: string; label: string; onClose: () => void }) {
  const { activeSlug } = useActiveOrg();
  const conns = useQuery({ queryKey: ["digifab-connections", activeSlug], queryFn: () => api.listDigifabConnections(activeSlug) });
  const email = String(conns.data?.items.find((c) => c.id === connectionId)?.config?.account_email ?? "");
  return (
    <Modal open onClose={onClose} title={`Sign in to ${label} again`} size="sm">
      {conns.isLoading ? null : <BambuConnectWizard signInAgain={{ connectionId, accountEmail: email }} onConnected={onClose} onCancel={onClose} />}
    </Modal>
  );
}

/** A "Sign in again" button that opens the modal for one connection. */
export function BambuSignInAgainButton({ connectionId, label, className }: { connectionId: string; label: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        className={className ?? "text-xs font-medium text-accent hover:underline"}
      >
        Sign in again
      </button>
      {open && <BambuSignInAgainModal connectionId={connectionId} label={label} onClose={() => setOpen(false)} />}
    </>
  );
}
