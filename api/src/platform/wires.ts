// Wires — the engine that fires user-configured bindings when
// events come in.
//
// At signup, bindings can be seeded with sensible defaults
// (inventory.stock.changed → projects.set_dependency_satisfied,
// etc.) so out-of-the-box behavior matches the old hardcoded flow.
//
// At runtime: emit() in api/src/platform/events.ts ALSO calls
// fireEvent here so any matching bindings fire. Modules' direct
// platform.events.on() handlers continue to work in parallel —
// the two routes coexist; wires are the user-configurable layer.
//
// Q1 from docs/architecture/wires-and-bundles.md: each binding
// has a `target` field describing what entity the action runs on.
//   - "self"  → action runs on the source entity (today's behaviour,
//                the default when target is unspecified).
//   - {rel,dir?,kind?} → walk entity_pairings from the source,
//                invoke the action once per discovered target.

import { AsyncLocalStorage } from "node:async_hooks";
import { sourceIdKey, type ActionInvokeActor, type WireEffect, type EventDelivery } from "@cobblr/platform-contract";
import { actionActed } from "@cobblr/platform-contract/action-result";
import { meta } from "../db/meta.js";
import { actionLabelOf, invoke } from "./actions.js";
import { baseKindOf, lookup, resolveKind, walkPairings } from "./entities.js";
import { lifecycleOf } from "./wire-lifecycle.js";
import { render } from "./templates.js";
import { eventForAuthor, fieldsHiddenFromAuthor } from "./wire-event-author.js";
import { templateDataOf } from "@cobblr/platform-contract/entity-metadata";
import { namePeopleForTemplate } from "./member-fields.js";
import { log as logActivity } from "./activity.js";
import { sandboxAwaitingVisitor } from "./sandbox-awaiting.js";
import { parseWireFilter, passesWireFilter } from "./wire-filter.js";
import { inWireRecords } from "./wire-records.js";
import { FiringLedger, firingKey } from "./wire-firing-key.js";
import { runVia, currentActor } from "../lib/request-context.js";

// Cycle guard. A wire's action may emit() further events — that's how
// multi-step wires compose — but nothing stops a user-authored cycle
// (e.g. a wire on inventory.stock.changed whose action is
// inventory:adjust-stock on self: the action re-emits the trigger and
// the chain never ends). Firing depth rides an AsyncLocalStorage so it
// survives the async hops between fireEvent → invoke → emit → fireEvent
// without threading a parameter through module code. Past
// MAX_WIRE_DEPTH the engine refuses to fire, writes one
// wire_depth_exceeded activity row (visible on /activity and the
// /wires firings panel), and lets the chain settle. 8 is far above any
// legitimate chain — the deepest shipped bundle composes 2.
const wireDepth = new AsyncLocalStorage<number>();
const MAX_WIRE_DEPTH = 8;

type WireTargetDecl =
  | "self"
  | { rel: string; dir?: "in" | "out"; kind?: string };

interface ResolvedTarget {
  kind: string;
  id: string;
}

/** Build the `event.actor` block from the current request context
 *  (set by requireAuth's AsyncLocalStorage), looking up display name
 *  + token name lazily. Out-of-request callers (boot-time backfill,
 *  the recurrence-fired path, etc.) get a `system` actor with null
 *  identifiers. */
async function resolveActor(): Promise<ActionInvokeActor> {
  const actor = currentActor();
  if (!actor) {
    return {
      user_id: null,
      display_name: null,
      auth_method: "system",
      api_token_id: null,
      api_token_name: null,
    };
  }
  // One query: pull user display_name (and api token name if present).
  const userRow = await meta
    .selectFrom("users")
    .select("display_name")
    .where("id", "=", actor.userId)
    .executeTakeFirst();
  let api_token_name: string | null = null;
  if (actor.authMethod === "api_token" && actor.apiTokenId) {
    const tokRow = await meta
      .selectFrom("api_tokens")
      .select("name")
      .where("id", "=", actor.apiTokenId)
      .executeTakeFirst();
    api_token_name = tokRow?.name ?? null;
  }
  return {
    user_id: actor.userId,
    display_name: userRow?.display_name ?? null,
    auth_method: actor.authMethod,
    api_token_id: actor.apiTokenId,
    api_token_name,
  };
}

/** Decide which entities the action should fire on. For `target: "self"`
 *  (or null/missing — back-compat) the source is the target. For an
 *  object target, walk entity_pairings via the kernel's resolver
 *  primitive (entities.walkPairings) to find the discovered targets. */
async function resolveTargets(
  orgId: string,
  sourceKind: string,
  sourceId: string,
  target: unknown,
): Promise<ResolvedTarget[]> {
  // null/undefined/string → "self" semantics. Empty payload (no source
  // entity at all — e.g. an event without a typical *Id) gets handled
  // by the caller; here we just trust sourceId is present.
  if (target === "none") {
    // Fire once with NO entity context — for trigger events that don't
    // originate from an entity (inbound webhooks). The action receives
    // an empty entity and locates its own target from its args.
    return [{ kind: sourceKind, id: "" }];
  }
  if (target === null || target === undefined || target === "self") {
    return sourceId ? [{ kind: sourceKind, id: sourceId }] : [];
  }
  if (typeof target !== "object") return [];
  const decl = target as WireTargetDecl;
  if (typeof decl === "string") {
    return sourceId ? [{ kind: sourceKind, id: sourceId }] : [];
  }
  if (!sourceId) return [];

  // Delegate to the kernel resolver — same logic, one place. The
  // resolver returns ResolvedEntity (already projected); we only need
  // (kind, id) here since the wire engine will look up fields again
  // for template rendering.
  const resolved = await walkPairings(orgId, { kind: sourceKind, id: sourceId }, decl);
  return resolved.map((r) => ({ kind: r.kind, id: r.id }));
}

export async function fireEvent(
  eventName: string,
  orgId: string,
  payload: Record<string, unknown>,
  delivery?: EventDelivery,
): Promise<void> {
  // Pull the bindings whose trigger matches this event. Most of the
  // time it's zero — keep the query cheap.
  const bindings = await meta
    .selectFrom("entity_action_bindings")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("trigger_type", "=", "event")
    .where("trigger_event", "=", eventName)
    .where("enabled", "=", true)
    .execute();
  // A kind's own "created / updated / deleted" event also runs the wires on
  // "a record is created / updated / deleted" of that kind (wire-lifecycle.ts).
  bindings.push(...(await lifecycleBindings(eventName, orgId, payload)));
  if (bindings.length === 0) return;
  if (await sandboxAwaitingVisitor(orgId)) {
    if (delivery) throw new Error("Workspace automations are paused");
    return;
  }

  const depth = wireDepth.getStore() ?? 0;
  if (depth >= MAX_WIRE_DEPTH) {
    console.error(
      `[wires] firing depth ${depth} reached on ${eventName} — ` +
        `likely a wire cycle; refusing to fire ${bindings.length} binding(s)`,
    );
    try {
      await logActivity({
        orgId,
        userId: null,
        action: "wire_depth_exceeded",
        ref: { module: null, entityType: "binding", entityId: bindings[0]!.id },
        diff: {
          event: eventName,
          depth,
          skipped_bindings: bindings.map((b) => ({ id: b.id, action: b.action_id })),
        },
      });
    } catch {
      /* swallow — guard logging is best-effort */
    }
    if (delivery) throw new Error("Automation depth exceeded");
    return;
  }
  await wireDepth.run(depth + 1, () => fireBindings(eventName, orgId, payload, bindings, delivery));
}

/** The on-create / on-update / on-delete wires this event runs: those on its
 *  kind, and those on a collection (instance) of its kind that the record is
 *  in. A record in another collection of the same kind runs none of them. */
async function lifecycleBindings(eventName: string, orgId: string, payload: Record<string, unknown>) {
  const life = lifecycleOf(eventName);
  if (!life) return [];
  const rows = await meta
    .selectFrom("entity_action_bindings")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("trigger_type", "=", life.trigger)
    .where("enabled", "=", true)
    .execute();
  const out: typeof rows = [];
  const idKey = sourceIdKey(await baseKindOf(orgId, life.baseKind));
  const sourceId = typeof payload[idKey] === "string" ? (payload[idKey] as string) : "";
  for (const b of rows) {
    const { base, instance } = await resolveKind(orgId, b.source_kind);
    if (base !== life.baseKind) continue;
    if (instance) {
      if (life.trigger === "on-delete") {
        if (payload.instance !== instance) continue;
      } else if (!sourceId || !(await lookup(orgId, b.source_kind, sourceId))) {
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

async function fireBindings(
  eventName: string,
  orgId: string,
  payload: Record<string, unknown>,
  bindings: Array<{
    id: string;
    source_kind: string;
    action_id: string;
    template: string | null;
    filter: unknown;
    args: unknown;
    target: unknown;
    /** Who made the automation: what its event data may carry is what they may read. */
    created_by?: string | null;
  }>,
  delivery?: EventDelivery,
): Promise<void> {
  // Resolve the request actor once per fire — every target of the
  // same firing shares the originating user/token (same audit identity).
  const actor = await resolveActor();
  const firedAt = new Date().toISOString();
  // One firing, one action per record: two bindings that resolve the same
  // entity with the same action and args (a bundle's top-level twin of its
  // instance wire, or two bundles that both restock on check-off) run it
  // once. See wire-firing-key.ts for the incident.
  const ledger = new FiringLedger();
  // A durable delivery's required recipients go first, so one that cannot
  // finish never keeps the stock write from running.
  const required = delivery?.required ?? [];
  if (required.length) bindings = [...bindings].sort((a, c) => Number(required.includes(c.action_id)) - Number(required.includes(a.action_id)));

  // Look up the source entity once if the payload carries an id.
  // Most events do: { orgId, partId, ... } / { orgId, taskId, ... }.
  for (const b of bindings) {
    try {
      // Identify the SOURCE entity ID from the event payload. By
      // convention, emitters put it under <camelCaseKindSuffix>Id
      // (partId, taskId, orderItemId, etc.) — the shared sourceIdKey()
      // helper derives that key from the source_kind, so emitters and the
      // engine agree without either hardcoding a kind. Multi-word suffixes
      // camelCase ('purchases:order_item' → 'orderItemId').
      //
      // Derived from the BASE kind, because a bundle installs an instance wire
      // with the instance's kind ("supplies:item") — which yields "itemId"
      // while the emitter, knowing only its own module, sends "partId". The key
      // just missed, sourceId came out "", and the wire silently never fired.
      // Every instance wire in every bundle was dead this way.
      const baseKind = await baseKindOf(orgId, b.source_kind);
      const idKey = sourceIdKey(baseKind);
      const sourceId =
        typeof payload[idKey] === "string" ? (payload[idKey] as string) : "";
      // What this automation is told: the event minus the fields its author may
      // not read (wire-event-scope.ts). The ids above are read from the whole event.
      const eventData = await eventForAuthor(orgId, b.source_kind, b.created_by ?? null, payload);

      // The records the wire is about (#6070, wire-records.ts): judged on the
      // SOURCE record, once, before any target runs. A wire narrowed to
      // records whose source cannot be judged stays quiet.
      const { filter: narrowing, error: unreadable } = parseWireFilter(b.filter);
      // A condition this version cannot read is not "no condition": the wire
      // would act on every change while the page says "only when ...". It
      // stays quiet and says why on the wires page.
      if (unreadable) {
        console.warn(`[wires] binding ${b.id} carries a condition that cannot be read; not firing: ${unreadable}`);
        await logWireFailure(orgId, b.id, b.action_id, eventName, "Its condition cannot be read, so it did not run. Open the automation and set the condition again.");
        continue;
      }
      if (narrowing?.in) {
        const source = sourceId ? await lookup(orgId, b.source_kind, sourceId) : null;
        const isIn = await inWireRecords(orgId, narrowing.in, { kind: b.source_kind, id: sourceId, fields: source?.fields ?? {} }).catch((err: unknown) => {
          console.warn(`[wires] binding ${b.id}: could not tell whether ${sourceId} is one of its records: ${(err as Error).message}`);
          return false;
        });
        if (!isIn) continue;
      }

      // Resolve the target set for this binding. "self" → just the source.
      // Object target → walk pairings.
      const targets = await resolveTargets(
        orgId,
        b.source_kind,
        sourceId,
        b.target,
      );

      // Fire the action once per discovered target. Each invocation is
      // independent; one failing doesn't skip the others.
      let failure: Error | null = null;
      for (const t of targets) {
        try {
          let rendered: string | undefined;
          // Template variables come from the TARGET entity, not the
          // source — that's what the action operates on. Plus a namespaced
          // event.* block so templates can reference event-payload fields
          // ({{event.delta}}, {{event.reason}}, {{event.actor.display_name}}).
          // target "none" fires with an empty id — never probe a resolver
          // with "" (uuid columns throw 22P02 on it).
          const ent = t.id ? await lookup(orgId, t.kind, t.id) : null;
          const entityFields = ent?.fields ?? {};
          // Build the template-data view. Payload fields flatten onto
          // `event.*` so the spec's `{{event.delta}}` example works
          // directly; the system-added keys (name, actor, timestamp,
          // trigger_type) come last so they win on any collision with
          // a payload key of the same name.
          const templateData: Record<string, unknown> = {
            ...(ent ? await namePeopleForTemplate(orgId, t.kind, templateDataOf(entityFields)) : templateDataOf(entityFields)),
            _title: ent?.title ?? "",
            event: {
              ...eventData,
              name: eventName,
              actor,
              timestamp: firedAt,
              trigger_type: "event" as const,
            },
          };
          // Wire CONDITION (B7): a structured predicate over the same data
          // the template sees. All conditions must hold or this target is
          // skipped, silently, like an event that matched no wire (a condition
          // doing its job isn't a failure). A condition that cannot be read
          // never gets this far (see above).
          const { filter } = parseWireFilter(b.filter);
          if (!passesWireFilter(filter, templateData)) continue;
          if (b.template) {
            rendered = render(b.template, templateData);
          }
          // Render string args against the same data, so a structured arg like
          // {{event.delta}} (set in the wire composer) resolves. Non-strings pass
          // through; a token-free string is returned unchanged — so wires with
          // static args are unaffected (backward-compatible).
          const renderedArgs =
            b.args && typeof b.args === "object"
              ? Object.fromEntries(
                  Object.entries(b.args as Record<string, unknown>).map(([k, v]) => [
                    k,
                    typeof v === "string" ? render(v, templateData) : v,
                  ]),
                )
              : undefined;

          // The target's kind is the binding's own; a "self" target on an
          // instance wire is the instance kind. Key the record by its BASE
          // kind so the twin on the module's kind is recognised as the same.
          const targetBaseKind = t.kind === b.source_kind ? baseKind : await baseKindOf(orgId, t.kind);
          const firing = { action_id: b.action_id, target_kind: targetBaseKind, target_id: t.id, args: renderedArgs, template: rendered };
          if (!ledger.claim(firing)) continue;
          const deliveryKey = `wire:${firingKey({ ...firing, args: b.args, template: b.template })}`;
          if (delivery?.completed.includes(deliveryKey)) continue;
          // Everything the action writes is marked as this automation's work, so
          // a record it creates reads "via automation <label>" rather than as a
          // hand edit, or as "someone" when a background event fired it (#3833).
          const viaLabel = await actionLabelOf(b.action_id).catch(() => null);
          const hiddenFields = await fieldsHiddenFromAuthor(orgId, t.kind, b.created_by ?? null).catch(() => ["image_path"]);
          const result = await runVia({ kind: "automation", label: viaLabel }, () => invoke(b.action_id, {
            orgId,
            userId: actor.user_id,
            entity: { kind: t.kind, id: t.id, fields: entityFields },
            wire: { id: b.id, ...(hiddenFields.length ? { hiddenFields } : {}) },
            event: {
              name: eventName,
              payload: eventData,
              actor,
              timestamp: firedAt,
              trigger_type: "event",
            },
            rendered,
            args: renderedArgs,
          }));
          if (delivery) {
            const outcome = result as { ok?: boolean; skipped?: boolean; deliverySatisfied?: boolean; error?: unknown; final?: boolean } | null;
            const satisfied = outcome?.skipped === true && (outcome.deliverySatisfied === true || !required.includes(b.action_id));
            if (!satisfied && (outcome?.ok === false || outcome?.error)) {
              const message = String(outcome?.error || "Automation did not complete");
              if (outcome?.final !== true || !delivery.refused) throw new Error(message);
              await delivery.refused(deliveryKey, message);
            }
            await delivery.acknowledge(deliveryKey);
          }
          // Log a successful firing so the /wires "recent firings" panel
          // can show what's running, not just what's failing. The user
          // can filter by action=wire_fired on /activity. The row carries
          // WORDS beside the ids: the action's own sentence for what it did
          // (`said`, the result's summary) and its declared label, so a feed
          // reads "Identified a photo of Black PLA" rather than an event id
          // and a reactor name (#3299). A declined action (nothing to do) is
          // said as such, so a feed can leave it out.
          try {
            const acted = actionActed(result);
            const r = (result ?? {}) as { summary?: unknown; error?: unknown; skipped?: unknown; subject?: unknown; activity_label?: unknown };
            // Three answers, three rows: it acted, it declined (nothing to do:
            // quiet), or it refused (the call could not be served: a failure
            // a person must see).
            if (!acted && r.skipped !== true) {
              await logWireFailure(orgId, b.id, b.action_id, eventName, typeof r.error === "string" && r.error.trim() ? r.error.trim() : "The action did not complete.", t, viaLabel);
              continue;
            }
            const said = acted && typeof r.summary === "string" && r.summary.trim() && !r.summary.trim().startsWith("{") ? r.summary.trim().slice(0, 200) : null;
            await logActivity({
              orgId,
              userId: null,
              action: "wire_fired",
              ref: { module: null, entityType: "binding", entityId: b.id },
              diff: {
                event: eventName,
                action: b.action_id,
                action_label: typeof r.activity_label === "string" ? r.activity_label : viaLabel,
                ...(r.subject && typeof r.subject === "object" ? { subject: r.subject } : {}),
                ...(said ? { said } : {}),
                ...(!acted ? { declined: true, ...(typeof r.error === "string" ? { reason: r.error.slice(0, 200) } : {}) } : {}),
                source_kind: b.source_kind,
                source_id: sourceId,
                target_kind: t.kind,
                target_id: t.id,
              },
            });
          } catch {
            /* swallow — happy-path logging is best-effort */
          }
        } catch (err) {
          failure ??= err as Error;
          const message = (err as Error).message;
          console.error(`[wires] binding ${b.id} failed on ${t.kind} ${t.id}:`, message);
          await logWireFailure(orgId, b.id, b.action_id, eventName, message, t);
        }
      }
      if (failure) {
        (failure as { wireLogged?: boolean }).wireLogged = true;
        if (delivery) throw failure;
      }
    } catch (err) {
      const message = (err as Error).message;
      // A target's own failure was logged where it happened.
      if (!(err as { wireLogged?: boolean }).wireLogged) {
        console.error(`[wires] binding ${b.id} failed:`, message);
        // Wire failure is logged but never re-thrown for a plain event:
        // events stay best-effort. The activity log surfaces it so the user
        // can see what went wrong.
        await logWireFailure(orgId, b.id, b.action_id, eventName, message);
      }
      if (delivery) throw err;
    }
  }
}

/** One wire_failed row: the automation, why, and the record it was acting on.
 *  Best-effort: it is already the error path. */
async function logWireFailure(
  orgId: string,
  bindingId: string,
  actionId: string,
  eventName: string,
  error: string,
  target?: { kind: string; id: string },
  label?: string | null,
): Promise<void> {
  try {
    await logActivity({
      orgId,
      userId: null,
      action: "wire_failed",
      ref: { module: null, entityType: "binding", entityId: bindingId },
      diff: {
        event: eventName,
        action: actionId,
        action_label: label ?? (await actionLabelOf(actionId).catch(() => null)),
        error,
        ...(target ? { target_kind: target.kind, target_id: target.id } : {}),
      },
    });
  } catch {
    /* swallow: already in the error path */
  }
}

// ─────────────────────── toggling a wire by id ─────────────────────
//
// The shared body of the platform:set-wire-enabled action. The bindings PATCH
// route keeps its full-edit single UPDATE (its behavior is pinned by tests and
// there is no validation rule to fork on a boolean write); this helper owns the
// action path's needs — the org-scoped lookup, the write, and the ledger entry
// that says WHO flipped it, because "why did my automation stop" must have an
// answer in the activity log.

export type SetWireEnabledResult =
  | { ok: true; wire: { id: string; action_id: string; source_kind: string; enabled: boolean } }
  | { ok: false; code: "not_found"; message: string };

export async function setWireEnabled(
  orgId: string,
  wireId: string,
  enabled: boolean,
  userId: string | null,
): Promise<SetWireEnabledResult> {
  const updated = await meta
    .updateTable("entity_action_bindings")
    .set({ enabled, updated_at: new Date() })
    .where("id", "=", wireId)
    .where("org_id", "=", orgId)
    .returning(["id", "action_id", "source_kind", "enabled"])
    .executeTakeFirst();
  if (!updated) {
    return {
      ok: false,
      code: "not_found",
      message: "No automation with that id in this workspace — check get_workspace_setup (automations).",
    };
  }
  await logActivity({
    orgId,
    userId: userId ?? undefined,
    action: enabled ? "wire_enabled" : "wire_disabled",
    ref: { module: null, entityType: "binding", entityId: updated.id },
    diff: { action_id: updated.action_id, source_kind: updated.source_kind, enabled },
  });
  return { ok: true, wire: updated };
}

/** What a gesture is about to do. The enabled event wires that would fire for
 *  a record of `sourceKind`, matched the way fireBindings matches (by base
 *  kind) and collapsed the way it fires (same action + args once). Static args
 *  only: a templated arg renders at firing time against the record. */
export async function effectsOf(orgId: string, eventName: string, sourceKind: string): Promise<WireEffect[]> {
  const rows = await meta
    .selectFrom("entity_action_bindings as b")
    .leftJoin("entity_actions as a", "a.id", "b.action_id")
    .select(["b.id as id", "b.source_kind", "b.action_id", "b.args", "a.label as label"])
    .where("b.org_id", "=", orgId)
    .where("b.trigger_type", "=", "event")
    .where("b.trigger_event", "=", eventName)
    .where("b.enabled", "=", true)
    .execute();
  if (rows.length === 0) return [];
  const wanted = await baseKindOf(orgId, sourceKind);
  const seen = new Set<string>();
  const out: WireEffect[] = [];
  for (const r of rows) {
    if ((await baseKindOf(orgId, r.source_kind)) !== wanted) continue;
    const args = r.args && typeof r.args === "object" ? (r.args as Record<string, unknown>) : null;
    const key = firingKey({ action_id: r.action_id, target_kind: wanted, target_id: "", args });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ binding_id: r.id, action_id: r.action_id, action_label: r.label ?? null, source_kind: r.source_kind, args });
  }
  return out;
}
