// Discord servers (#9912): link a server through Discord's own screen, see its
// categories and channels, and say which ones Cobblr manages. A channel made by
// hand shows here, can be picked as a destination, and is changed only after it
// is handed over. Cobblr never deletes a channel: archiving moves it to
// "Archived" and stops posting.

import { useState } from "react";
import { MessageSquare, Plus, RefreshCw } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal, errorSentence, productName, useConfirm, useToast } from "@cobblr/platform-web";
import { api, type DiscordChannelRow, type DiscordServer } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { useRoleAtLeast } from "../lib/can";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { SettingsSection } from "./SettingsSection";

const field = "px-2 py-1 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900 w-full";
const btn = "text-xs text-accent hover:underline disabled:opacity-40 disabled:no-underline";

function whose(c: DiscordChannelRow): string {
  if (c.archived) return "Archived";
  if (!c.managed) return "Not managed";
  if (c.for_a_rule) return "Made for a rule";
  return c.managed_by === "handed" ? "Handed over" : `Made by ${productName()}`;
}

export function DiscordServersSection() {
  const { activeSlug: slug } = useActiveOrg();
  const toast = useToast();
  const qc = useQueryClient();
  const may = useRoleAtLeast(ADMIN_TIER);
  const status = useQuery({ queryKey: ["discord-server-status", slug], queryFn: () => api.discordServerStatus(slug), enabled: !!slug });
  const linkInfo = useQuery({ queryKey: ["discord-link-info", slug], queryFn: () => api.discordLinkInfo(slug), enabled: !!slug });
  const servers = useQuery({ queryKey: ["discord-servers", slug], queryFn: () => api.listDiscordServers(slug), enabled: !!slug });
  const link = useMutation({
    mutationFn: () => api.linkDiscordServer(slug),
    onSuccess: (r) => {
      // Discord's own authorization screen; it sends the person back to this page.
      window.location.assign(r.url);
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't start linking")),
  });
  const returned = new URLSearchParams(window.location.search).get("discord_server");
  const configured = status.data?.configured === true && linkInfo.data?.configured === true;

  return (
    <SettingsSection
      id="discord-servers"
      title="Discord servers"
      icon={MessageSquare}
      blurb={`Add the ${productName()} bot to your server, see its channels here, and let print updates make a channel for each printer.`}
      action={may ? <button type="button" className={btn} disabled={!configured || link.isPending} onClick={() => link.mutate()}><Plus size={12} className="inline" /> Add the bot to a server</button> : null}
    >
      {returned === "linked" && <p className="text-xs text-moss-600 dark:text-moss-400 mb-2">The server is linked.</p>}
      {returned === "taken" && <p className="text-xs text-ember-600 dark:text-ember-400 mb-2">That Discord server is already linked to another workspace. A server can be linked to one workspace; unlink it there first.</p>}
      {returned === "error" && <p className="text-xs text-ember-600 dark:text-ember-400 mb-2">Discord did not finish linking the server. Try again.</p>}
      {status.data && linkInfo.data && !configured && (
        <div className="text-xs text-muted dark:text-slate-400 border border-line dark:border-slate-700 rounded p-3 mb-3">
          Discord servers are not set up on this server yet. The operator sets{" "}
          {[...(status.data.missing ?? []), ...(linkInfo.data.configured ? [] : ["DISCORD_SERVER_REDIRECT_URI (or PUBLIC_BASE_URL)"])].join(", ")}
          {linkInfo.data.redirect_uri ? <>, and adds <code>{linkInfo.data.redirect_uri}</code> as a redirect on the Discord app</> : null}.
        </div>
      )}
      {configured && (
        <p className="text-[11px] text-faint mb-3">
          {productName()} asks Discord for the least it needs: View Channels, Manage Channels, Send Messages, Attach Files and Embed Links. It never deletes a channel, and changes only channels it made or you hand over.
        </p>
      )}
      {servers.data && servers.data.items.length === 0 && <p className="text-xs text-muted italic">No server linked yet.</p>}
      <div className="space-y-4">
        {(servers.data?.items ?? []).map((s) => (
          <ServerCard key={s.id} server={s} slug={slug} may={may === true} configured={configured} onChanged={() => void qc.invalidateQueries({ queryKey: ["discord-servers", slug] })} />
        ))}
      </div>
    </SettingsSection>
  );
}

function ServerCard({ server, slug, may, configured, onChanged }: { server: DiscordServer; slug: string; may: boolean; configured: boolean; onChanged: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const key = ["discord-channels", slug, server.id];
  const channels = useQuery({ queryKey: key, queryFn: () => api.listDiscordChannels(slug, server.id) });
  const rows = channels.data?.items ?? [];
  const categories = rows.filter((c) => c.kind === "category");
  const [making, setMaking] = useState<"category" | "channel" | null>(null);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [renaming, setRenaming] = useState<DiscordChannelRow | null>(null);
  const [moving, setMoving] = useState<DiscordChannelRow | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: key });
  const done = (msg: string) => () => { toast.success(msg); refresh(); setMaking(null); setRenaming(null); setMoving(null); setName(""); };
  const fail = (what: string) => (e: unknown) => toast.error(errorSentence(e, what));

  const sync = useMutation({ mutationFn: () => api.syncDiscordServer(slug, server.id), onSuccess: done("Read the server again"), onError: fail("Couldn't read the server") });
  const make = useMutation({
    mutationFn: () => (making === "category" ? api.createDiscordCategory(slug, server.id, name.trim()) : api.createDiscordChannel(slug, server.id, { name: name.trim(), category_id: parent || null })),
    onSuccess: done("Made it"), onError: fail("Couldn't make it"),
  });
  const rename = useMutation({ mutationFn: () => api.renameDiscordChannel(slug, renaming!.id, name.trim()), onSuccess: done("Renamed"), onError: fail("Couldn't rename it") });
  const move = useMutation({ mutationFn: () => api.moveDiscordChannel(slug, moving!.id, parent || null), onSuccess: done("Moved"), onError: fail("Couldn't move it") });
  const archive = useMutation({ mutationFn: (c: DiscordChannelRow) => api.archiveDiscordChannel(slug, c.id), onSuccess: done("Archived: moved to Archived, nothing was deleted"), onError: fail("Couldn't archive it") });
  const hand = useMutation({ mutationFn: (v: { c: DiscordChannelRow; handed: boolean }) => api.handOverDiscordChannel(slug, v.c.id, v.handed), onSuccess: done("Done"), onError: fail("Couldn't change that") });
  const unlink = useMutation({ mutationFn: () => api.unlinkDiscordServer(slug, server.id), onSuccess: () => { toast.success("Unlinked. Its channels stay in Discord."); onChanged(); }, onError: fail("Couldn't unlink it") });

  const text = (parentId: string | null) => rows.filter((c) => c.kind === "text" && c.parent_id === parentId);
  const line = (c: DiscordChannelRow) => (
    <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-1 text-sm">
      <span className="flex-1 min-w-0 truncate text-content dark:text-mortar-100">{c.kind === "category" ? c.name : `#${c.name}`}</span>
      <span className={"text-[10px] uppercase tracking-wider " + (c.managed ? "text-moss-600 dark:text-moss-400" : "text-faint")}>{whose(c)}</span>
      {may && configured && c.kind !== "other" && c.managed && !c.archived && (
        <>
          <button type="button" className={btn} aria-label={`Rename ${c.name}`} onClick={() => { setRenaming(c); setName(c.name); }}>Rename</button>
          {c.kind === "text" && <button type="button" className={btn} aria-label={`Move ${c.name}`} onClick={() => { setMoving(c); setParent(c.parent_id ?? ""); }}>Move</button>}
          {c.kind === "text" && (
            <button type="button" className={btn} aria-label={`Archive ${c.name}`} disabled={archive.isPending} onClick={async () => { if (await confirm({ title: `Archive #${c.name}?`, message: "It moves to the Archived category and nothing posts there any more. Nothing is deleted: to delete a channel, do it in Discord.", confirmLabel: "Archive" })) archive.mutate(c); }}>Archive</button>
          )}
        </>
      )}
      {may && configured && c.kind !== "other" && c.managed_by !== "cobblr" && (
        <button type="button" className={btn} disabled={hand.isPending} aria-label={c.managed ? `Take ${c.name} back` : `Hand ${c.name} to ${productName()}`} onClick={() => hand.mutate({ c, handed: !c.managed })}>{c.managed ? "Take back" : `Hand to ${productName()}`}</button>
      )}
    </li>
  );

  return (
    <div className="border border-line dark:border-slate-700 rounded">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line dark:border-slate-700">
        <span className="font-medium text-sm text-content dark:text-mortar-100 flex-1 truncate">{server.name}</span>
        {server.last_sync_error && <span className="text-[11px] text-ember-600 dark:text-ember-400">{server.last_sync_error}</span>}
        {may && configured && <button type="button" className={btn} onClick={() => sync.mutate()} disabled={sync.isPending}><RefreshCw size={11} className="inline" /> Read again</button>}
        {may && configured && <button type="button" className={btn} onClick={() => { setMaking("category"); setName(""); }}>New category</button>}
        {may && configured && <button type="button" className={btn} onClick={() => { setMaking("channel"); setName(""); setParent(""); }}>New channel</button>}
        {may && <button type="button" className="text-xs text-faint hover:text-ember-500" disabled={unlink.isPending} onClick={async () => { if (await confirm({ title: `Unlink ${server.name}?`, message: `${productName()} stops managing it. Its channels stay in Discord exactly as they are.`, confirmLabel: "Unlink" })) unlink.mutate(); }}>Unlink</button>}
      </div>
      {channels.isError && <p className="px-3 py-2 text-xs text-ember-600 dark:text-ember-400">{errorSentence(channels.error, "Couldn't read the channels")}</p>}
      <ul className="divide-y divide-line dark:divide-slate-800">
        {text(null).map(line)}
        {categories.map((cat) => (
          <li key={cat.id}>
            <ul>{[line(cat), ...text(cat.discord_id).map((c) => <div key={c.id} className="pl-4">{line(c)}</div>)]}</ul>
          </li>
        ))}
      </ul>
      {(making || renaming || moving) && (
        <Modal open onClose={() => { setMaking(null); setRenaming(null); setMoving(null); }} title={making === "category" ? "New category" : making === "channel" ? "New channel" : renaming ? `Rename ${renaming.name}` : `Move #${moving!.name}`}>
          <div className="space-y-3 text-sm">
            {!moving && <label className="block">Name<input autoFocus value={name} onChange={(e) => setName(e.target.value)} className={field} /></label>}
            {(making === "channel" || moving) && (
              <label className="block">Category
                <select value={parent} onChange={(e) => setParent(e.target.value)} className={field}>
                  <option value="">No category</option>
                  {categories.map((c) => <option key={c.id} value={c.discord_id}>{c.name}</option>)}
                </select>
              </label>
            )}
            <button type="button" className="px-3 py-1 text-xs rounded bg-cobble-600 hover:bg-cobble-700 text-white disabled:opacity-50" disabled={make.isPending || rename.isPending || move.isPending || (!moving && !name.trim())} onClick={() => (making ? make.mutate() : renaming ? rename.mutate() : move.mutate())}>Save</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
