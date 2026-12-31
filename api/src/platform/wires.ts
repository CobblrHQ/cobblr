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

import type { TriggerType } from "../db/schema.js";
import { durableAction, recordWireEvent, deliverWireEvent } from "./wire-receipts.js";
import { sourceIdKey, type ActionInvokeContext, type ActionInvokeActor, type WireEffect, type EventDelivery } from "@cobblr/platform-contract";
import { actionActed } from "@cobblr/platform-contract/action-result";
import { meta } from "../db/meta.js";
import { actionLabelOf, invoke } from "./actions.js";
import { baseKindOf, lookup, resolveKind, walkPairings } from "./entities.js";
import { wireIsForRecord } from "./wire-record-home.js";
import { lifecycleOf } from "./wire-lifecycle.js";
import { render } from "./templates.js";
import { withoutFields } from "./wire-event-scope.js";
import { eventForAuthor, fieldsHiddenFromAuthor, requireAuthorRecords } from "./wire-event-author.js";
import { templateDataOf } from "@cobblr/platform-contract/entity-metadata";
import { namePeopleForTemplate } from "./member-fields.js";
import { explain } from "./explain.js";
import { log as logActivity } from "./activity.js";
import { sandboxAwaitingVisitor } from "./sandbox-awaiting.js";
import { parseWireFilter, passesWireFilter } from "./wire-filter.js";
import { inWireRecords } from "./wire-records.js";
import { FiringLedger, firingKey } from "./wire-firing-key.js";
import { perReadRequest, runBecause, runVia, currentActor } from "../lib/request-context.js";
import { WireChainRefusal, checkWireFanOut, runWireAction, runWireChain } from "./wire-chain.js";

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
export async function resolveActor(): Promise<ActionInvokeActor> {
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
  // A wall screen acts for nobody: its own name is who did it.
  if (actor.screen) {
    return { user_id: null, display_name: actor.screen.name, auth_method: actor.authMethod, api_token_id: actor.apiTokenId, api_token_name: actor.screen.name };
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
export async function resolveTargets(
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
  unrecorded = false,
): Promise<void> {
  const bindings = await matchingWireBindings(eventName, orgId, payload, delivery);
  if (bindings.length === 0) return;
  const receipt = unrecorded ? null : await recordWireEvent(orgId, eventName, payload, bindings, delivery);
  if (receipt) {
    await deliverWireEvent(orgId, receipt, delivery);
    return;
  }
  if (await sandboxAwaitingVisitor(orgId)) {
    if (delivery) throw new Error("Workspace automations are paused");
    return;
  }

  try {
    await runWireChain(() => fireBindings(eventName, orgId, payload, bindings, delivery));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // An automation's own failure is on its row already; only a refusal before any of them started is said here.
    if (!(error as { wireLogged?: boolean } | null)?.wireLogged) await logWireFailure(orgId, bindings[0]!.id, bindings[0]!.action_id, eventName, message);
    if (delivery) throw error;
  }
}

type WireBindingRows = Awaited<ReturnType<typeof loadWireBindings>>;
const transactionBindings = new WeakMap<object, Map<string, Promise<WireBindingRows>>>();

async function loadWireBindings(orgId: string, trigger: TriggerType, eventName?: string) {
  let query = meta.selectFrom("entity_action_bindings").selectAll()
    .where("org_id", "=", orgId).where("trigger_type", "=", trigger).where("enabled", "=", true);
  if (eventName) query = query.where("trigger_event", "=", eventName);
  return query.execute();
}

export async function matchingWireBindings(eventName: string, orgId: string, _payload: Record<string, unknown>, delivery?: EventDelivery, transaction?: object) {
  const at = delivery?.occurredAt ? new Date(delivery.occurredAt) : new Date();
  let cache = transaction && transactionBindings.get(transaction);
  if (transaction && !cache) {
    cache = new Map();
    transactionBindings.set(transaction, cache);
  }
  const load = (trigger: TriggerType, event?: string) => {
    const key = JSON.stringify([orgId, trigger, event]);
    let pending = cache?.get(key);
    if (!pending) {
      pending = loadWireBindings(orgId, trigger, event);
      cache?.set(key, pending);
    }
    return pending;
  };
  const bindings = [...await load("event", eventName)];
  const life = lifecycleOf(eventName);
  if (life) {
    for (const b of await load(life.trigger)) {
      const { base } = await resolveKind(orgId, b.source_kind);
      if (base === life.baseKind) bindings.push(b);
    }
  }
  const eligible = bindings.filter(b =>
    (!b.created_at || new Date(b.created_at).getTime() <= at.getTime()) &&
    (!delivery?.occurredAt || !b.updated_at || new Date(b.updated_at).getTime() <= at.getTime() || delivery.required?.includes(b.action_id)),
  );
  return eligible;
}

/** Whether an automation is for the record this event names. A deleted record
 *  cannot be looked up; some deletions say which collection it was in. */
async function isForEventRecord(orgId: string, sourceKind: string, recordId: string, eventName: string, payload: Record<string, unknown>): Promise<boolean> {
  if (typeof payload.instance === "string" && lifecycleOf(eventName)?.trigger === "on-delete") {
    const { instance } = await resolveKind(orgId, sourceKind);
    return !instance || payload.instance === instance;
  }
  return wireIsForRecord(orgId, sourceKind, recordId);
}

export async function fireBindings(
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
    receiptTargets?: ResolvedTarget[];
    preparationError?: string;
    preparationRefused?: boolean;
    trigger_type?: string;
    /** Who made the automation: what its event data may carry is what they may read. */
    created_by?: string | null;
  }>,
  delivery?: EventDelivery,
  savedActor?: ActionInvokeActor,
  savedAt?: string,
): Promise<void> {
  // Resolve the request actor once per fire — every target of the
  // same firing shares the originating user/token (same audit identity).
  const actor = savedActor ?? await resolveActor();
  const firedAt = savedAt ?? new Date().toISOString();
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
  let firstFailure: unknown;
  for (const b of bindings) {
    if (delivery?.completed.includes(`guard:${b.id}`)) continue;
    if (delivery?.blocked?.includes(`guard:${b.id}`)) {
      delivery.deferred?.(`guard:${b.id}`);
      firstFailure ??= Object.assign(new Error("An earlier change is still waiting for this automation."), { wireLogged: true });
      continue;
    }
    try {
      if (b.preparationError) throw b.preparationRefused ? new WireChainRefusal(b.preparationError) : new Error(b.preparationError);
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
      if (b.trigger_type && b.trigger_type !== "event") {
        const { instance } = await resolveKind(orgId, b.source_kind);
        if (instance && (b.trigger_type === "on-delete"
          ? payload.instance !== instance
          : !sourceId || !(await lookup(orgId, b.source_kind, sourceId)))) continue;
      } else if (sourceId && b.target !== "none" && !required.includes(b.action_id)) {
        // An event names a record of the base kind, whichever collection it is in.
        if (!(await isForEventRecord(orgId, b.source_kind, sourceId, eventName, payload))) continue;
      }
      // What this automation is told: the event minus the fields its author may
      // not read (wire-event-scope.ts). The ids above are read from the whole event.
      await requireAuthorRecords(orgId, b.created_by ?? null, [sourceId]);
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
        throw new Error("Its condition cannot be read, so it did not run. Open the automation and set the condition again.");
      }
      if (narrowing?.in) {
        const source = sourceId ? await lookup(orgId, b.source_kind, sourceId) : null;
        const isIn = await inWireRecords(orgId, narrowing.in, { kind: b.source_kind, id: sourceId, fields: source?.fields ?? {} }).catch((err: unknown) => {
          if (delivery) throw err;
          console.warn(`[wires] binding ${b.id}: could not tell whether ${sourceId} is one of its records: ${(err as Error).message}`);
          return false;
        });
        if (!isIn) {
          await explain({ orgId, ref: { module: null, entityType: "binding", entityId: b.id }, said: "The automation did not run.", because: { rule: "The source record was outside this automation's chosen records, or could not be checked.", leftAlone: true, subject: "records-filter" } });
          continue;
        }
      }

      // Resolve the target set for this binding. "self" → just the source.
      // Object target → walk pairings.
      const targets = b.receiptTargets ?? await resolveTargets(
        orgId,
        b.source_kind,
        sourceId,
        b.target,
      );

      try { checkWireFanOut(targets.length); } catch (error) {
        throw new WireChainRefusal(`${b.action_id} (${b.id}): ${error instanceof Error ? error.message : String(error)}`);
      }

      // Fire the action once per discovered target. Each invocation is
      // independent; one failing doesn't skip the others.
      let failure: Error | null = null;
      for (const t of targets) {
        const guardKey = `guard:${b.id}:${t.kind}:${t.id}`;
        if (delivery?.completed.includes(guardKey)) continue;
        try {
          let rendered: string | undefined;
          // Template variables come from the TARGET entity, not the
          // source — that's what the action operates on. Plus a namespaced
          // event.* block so templates can reference event-payload fields
          // ({{event.delta}}, {{event.reason}}, {{event.actor.display_name}}).
          // target "none" fires with an empty id — never probe a resolver
          // with "" (uuid columns throw 22P02 on it).
          await requireAuthorRecords(orgId, b.created_by ?? null, [sourceId, t.id]);
          const ent = t.id ? await lookup(orgId, t.kind, t.id) : null;
          const hiddenFields = await fieldsHiddenFromAuthor(orgId, t.kind, b.created_by ?? null);
          const entityFields = withoutFields(ent?.fields ?? {}, hiddenFields);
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
          if (!passesWireFilter(filter, templateData)) {
            await explain({ orgId, ref: { module: null, entityType: "binding", entityId: b.id }, said: "The automation did not run.", because: { rule: "The event did not meet the saved condition.", leftAlone: true, subject: `condition:${t.id}` } });
            continue;
          }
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
          const context: ActionInvokeContext = {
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
          };
          const result = await runWireAction(`${orgId}:${firingKey(firing)}`, () => durableAction(delivery, b.id, t, b.action_id === "inventory:adjust-stock" && !renderedArgs?.draws ? b.action_id : "unkeyed", async (operationId, saved) => runBecause({ rule: "The event matched this automation's saved condition, so its chosen action was requested." }, () => runVia({ kind: "automation", label: viaLabel }, () => {
            const ask = saved ?? context;
            return invoke(b.action_id, { ...ask, operationId, event: { ...ask.event, payload: { ...ask.event.payload, ...(operationId ? { operationId } : {}) } } });
          })), context, async saved => {
            await requireAuthorRecords(orgId, b.created_by ?? null, [sourceId, saved.entity?.id ?? ""]);
            const currentEvent = await eventForAuthor(orgId, b.source_kind, b.created_by ?? null, saved.event.payload);
            if (JSON.stringify(currentEvent) !== JSON.stringify(saved.event.payload)
              || JSON.stringify(withoutFields(saved.entity?.fields, hiddenFields)) !== JSON.stringify(saved.entity?.fields)
              || hiddenFields.some(field => !saved.wire?.hiddenFields?.includes(field))) {
              throw new Error("Delivery held because the author's read permissions changed. Retry to render it with current permissions.");
            }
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
              because: { rule: acted ? "The event met the saved condition and the chosen action ran." : "The event met the condition, but the action found nothing to change.", leftAlone: !acted },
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
          const message = (err as Error).message;
          console.error(`[wires] binding ${b.id} failed on ${t.kind} ${t.id}:`, message);
          await logWireFailure(orgId, b.id, b.action_id, eventName, message, t);
          if (err instanceof WireChainRefusal) {
            await delivery?.acknowledge(guardKey);
            continue;
          }
          failure ??= new Error(`${b.action_id} on ${t.kind} ${t.id || "workspace"}: ${message}`);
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
        if (err instanceof Error) (err as { wireLogged?: boolean }).wireLogged = true;
      }
      if (err instanceof WireChainRefusal) {
        await delivery?.acknowledge(`guard:${b.id}`);
        continue;
      }
      if (delivery?.failed) await delivery.failed(`guard:${b.id}`, message);
      firstFailure ??= err;
    }
  }
  if (delivery && firstFailure) throw firstFailure;
}

/** One wire_failed row: the automation, why, and the record it was acting on.
 *  Best-effort: it is already the error path. */
export async function logWireFailure(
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
      because: { rule: "The saved wire’s chosen action did not complete. Its authorized owner can inspect the failure on the wire.", ledTo: ["Read the recorded changes before retrying; an interrupted action may have made some of them."] },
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
 *  kind, and a collection's wire for its own records only) and collapsed the
 *  way it fires (same action + args once). Static args only: a templated arg
 *  renders at firing time against the record.
 *
 *  `recordId`: the record itself, looked up where it is now. Without it the
 *  kind is taken at its word, and a module's own kind means a record in no
 *  collection. */
export async function effectsOf(orgId: string, eventName: string, sourceKind: string, recordId?: string): Promise<WireEffect[]> {
  const rows = await perReadRequest(`wire-effects:${orgId}:${eventName}`, () => meta
    .selectFrom("entity_action_bindings as b")
    .leftJoin("entity_actions as a", "a.id", "b.action_id")
    .select(["b.id as id", "b.source_kind", "b.action_id", "b.args", "b.target", "a.label as label"])
    .where("b.org_id", "=", orgId)
    .where("b.trigger_type", "=", "event")
    .where("b.trigger_event", "=", eventName)
    .where("b.enabled", "=", true)
    .execute());
  if (rows.length === 0) return [];
  const asked = await resolveKind(orgId, sourceKind);
  const isFor = new Map<string, boolean>();
  const isForIt = async (wireKind: string): Promise<boolean> => {
    let is = isFor.get(wireKind);
    if (is === undefined) {
      is = recordId ? await wireIsForRecord(orgId, wireKind, recordId) : wireKind === sourceKind;
      isFor.set(wireKind, is);
    }
    return is;
  };
  const seen = new Set<string>();
  const out: WireEffect[] = [];
  for (const r of rows) {
    const its = await resolveKind(orgId, r.source_kind);
    if (its.base !== asked.base) continue;
    if (its.instance && r.target !== "none" && !(await isForIt(r.source_kind))) continue;
    const args = r.args && typeof r.args === "object" ? (r.args as Record<string, unknown>) : null;
    const key = firingKey({ action_id: r.action_id, target_kind: asked.base, target_id: "", args });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ binding_id: r.id, action_id: r.action_id, action_label: r.label ?? null, source_kind: r.source_kind, args });
  }
  return out;
}
