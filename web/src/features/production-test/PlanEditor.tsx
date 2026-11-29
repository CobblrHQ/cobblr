import { errorSentence } from "@cobblr/platform-web";
import { NumberField } from "@cobblr/platform-web";
import { randomId } from "@cobblr/platform-contract/random-id";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ProductionPlan, ProductionStep, ProductionLimits } from "./production-test";
import { api } from "../../lib/api";
import { AVR_FUSES, PROGRAMMERS } from "@cobblr/platform-contract/production-programmers";
import { PIN_EDGES, PIN_UNITS, PROBE_CHANNELS, PROBES } from "@cobblr/platform-contract/production-steps";
/** What a person calls each kind of check. */
export const STEP_KIND_LABEL: Record<ProductionStep["kind"], string> = { instrument: "Instrument", capture: "Logic capture", serial: "Talk to the board", program: "Program firmware", probe: "Debug probe", pin: "Fixture pin", operator: "Operator check", wait: "Wait", script: "Custom script" };
export type Ref = { kind: string; id: string };
const field = "block w-full min-h-12 rounded border border-line bg-surface px-3 py-2", button = "min-h-12 rounded border border-line px-4 py-2 disabled:opacity-50";
export function ProductionRefPicker({ slug, label, value, onChange, profile }: { slug: string; label: string; value?: Ref; onChange: (value?: Ref) => void; profile?: string }) {
 const [kind, setKind] = useState(value?.kind ?? ""), [search, setSearch] = useState("");
 const kinds = useQuery({ queryKey: ["entity-kinds", slug], queryFn: () => api.listEntityKinds(slug) });
 const chosen = kind || kinds.data?.items.find(k => !profile || k.profile === profile)?.id || "";
 const items = useQuery({ queryKey: ["production-ref", slug, chosen, search], enabled: !!chosen, queryFn: () => api.listEntities(slug, chosen, search || undefined) });
 return <fieldset className="min-w-0 space-y-2"><legend>{label}</legend><label>Collection<select className={field} value={chosen} onChange={e => { setKind(e.target.value); onChange(undefined); }}>{kinds.data?.items.filter(k => !profile || k.profile === profile).map(k => <option key={k.id} value={k.id}>{k.display_name_plural || k.display_name}</option>)}</select></label><label>Find a record<input className={field} value={search} onChange={e => setSearch(e.target.value)} /></label><label>Record<select className={field} value={value?.id ?? ""} onChange={e => onChange(e.target.value ? { kind: chosen, id: e.target.value } : undefined)}><option value="">Choose a record</option>{items.data?.items.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>{(kinds.error || items.error) && <p role="alert">{String(kinds.error || items.error)}</p>}</fieldset>;
}
export function ProductionFilePicker({ slug, label, value, onChange, pin }: { slug: string; label: string; value?: string; onChange: (file: { file_id: string; sha256: string }) => void; pin: (id: string) => Promise<{ file_id: string; sha256: string }> }) {
 const [search, setSearch] = useState(""), [error, setError] = useState("");
 // paginate-ok: a picker shows the first 30 files matching what is typed; typing more narrows it
 const files = useQuery({ queryKey: ["production-files", slug, search], queryFn: () => api.listFiles(slug, undefined, { q: search, limit: 30 }) });
 return <fieldset className="space-y-2"><legend>{label}</legend><label>Find a file<input className={field} value={search} onChange={e => setSearch(e.target.value)} /></label><label>File<select className={field} value={value ?? ""} onChange={e => { if (e.target.value) void pin(e.target.value).then(onChange).catch(e => setError(errorSentence(e))); }}><option value="">Choose from Files</option>{files.data?.items.map(f => <option key={f.id} value={f.id}>{f.filename}</option>)}</select></label>{error && <p role="alert">{error}</p>}</fieldset>;
}
function newStep(kind: ProductionStep["kind"]): ProductionStep {
 const base = { id: `step_${randomId().replaceAll("-", "").slice(0, 12)}`, name: "New check", timeout_ms: 30_000 };
 switch (kind) {
  case "instrument": return { ...base, kind, instrument: "supply", operation: "measure", quantity: "voltage", limits: { kind: "range", min: 3.2, max: 3.4, unit: "V" } };
  case "capture": return { ...base, kind, instrument: "logic", channels: "D0,D1", sample_rate: 1_000_000, duration_ms: 1000, decoder: "uart", limits: { kind: "regex", pattern: "READY", flags: "" } };
  case "serial": return { ...base, kind, device: "board", baud_rate: 115200, ending: "lf", serial_from_value: false, limits: { kind: "expected", value: "READY" } };
  case "program": return { ...base, kind, tool: "esptool", device: "board", firmware: { file_id: "", sha256: "" }, parameters: {}, verify: "readback", timeout_ms: 120_000 };
  case "probe": return { ...base, kind, tool: "openocd", device: "swd", action: { op: "identify", expect: "0x" } };
  case "pin": return { ...base, kind, name: "Lid closed", device: "fixture", action: { op: "read", pin: "LID_CLOSED", expect: "low" } };
  case "operator": return { ...base, kind, response: "pass-fail", prompt: "Is the LED green?", serial_from_value: false, photo_required: false, timeout_ms: 300_000 };
  case "wait": return { ...base, kind, duration_ms: 1000 };
  case "script": return { ...base, kind, framework: "python", script: { file_id: "", sha256: "" }, args: {}, devices: [], timeout_ms: 10_000 };
 }
}
export const emptyProductionPlan = (): ProductionPlan => ({ schema_version: 1, name: "", version: 1, instruments: {}, controlled_instruments: [], on_fail: "stop", steps: [newStep("operator")] });
function LimitsEditor({ value, onChange, none = "Successful operation" }: { value?: ProductionLimits; onChange: (value?: ProductionLimits) => void; none?: string }) {
 return <fieldset className="space-y-2"><legend>Pass limits</legend><label>Compare<select className={field} value={value?.kind ?? "none"} onChange={e => onChange(e.target.value === "range" ? { kind: "range", unit: "V" } : e.target.value === "expected" ? { kind: "expected", value: "" } : e.target.value === "regex" ? { kind: "regex", pattern: "", flags: "" } : undefined)}><option value="none">{none}</option><option value="range">Numeric range</option><option value="expected">Expected value</option><option value="regex">Reply pattern (RE2)</option></select></label>{value?.kind === "range" && <><label>Minimum<NumberField className={field} value={value.min ?? null} onChange={n => onChange({ ...value, min: n })} onClear={() => onChange({ ...value, min: undefined })} /></label><label>Maximum<NumberField className={field} value={value.max ?? null} onChange={n => onChange({ ...value, max: n })} onClear={() => onChange({ ...value, max: undefined })} /></label></>}{value?.kind === "expected" && <><label>Value type<select className={field} value={typeof value.value} onChange={e => onChange({ ...value, value: e.target.value === "number" ? 0 : e.target.value === "boolean" ? true : "" })}><option value="string">Text</option><option value="number">Number</option><option value="boolean">True or false</option></select></label><label>Expected{typeof value.value === "number" ? <NumberField className={field} value={value.value} onChange={n => onChange({ ...value, value: n })} /> : <input className={field} value={String(value.value)} onChange={e => onChange({ ...value, value: typeof value.value === "boolean" ? e.target.value === "true" : e.target.value })} />}</label></>}{(value?.kind === "range" || value?.kind === "expected") && <label>Unit<input className={field} value={value.unit ?? ""} onChange={e => onChange({ ...value, unit: e.target.value || undefined } as ProductionLimits)} /></label>}{value?.kind === "regex" && <><label>Pattern<input className={field} value={value.pattern} onChange={e => onChange({ ...value, pattern: e.target.value })} /></label><label>Pattern flags<select className={field} value={value.flags} onChange={e => onChange({ ...value, flags: e.target.value as "" | "i" | "m" | "im" })}><option value="">Exact case</option><option value="i">Ignore case</option><option value="m">Multiple lines</option><option value="im">Ignore case, multiple lines</option></select></label></>}</fieldset>;
}
export function PlanEditor({ slug, initial, save, pin, busy }: { slug: string; initial?: ProductionPlan; save: (plan: ProductionPlan) => Promise<void>; pin: (id: string) => Promise<{ file_id: string; sha256: string }>; busy: boolean }) {
 const [plan, setPlan] = useState<ProductionPlan>(initial ?? emptyProductionPlan()), [addKind, setAddKind] = useState<ProductionStep["kind"]>("operator"), [alias, setAlias] = useState("supply"), [binding, setBinding] = useState(""), [error, setError] = useState("");
 const fleet = useQuery({ queryKey: ["digifab-fleet", slug], queryFn: () => api.getDigifabFleet(slug) });
 const patch = (index: number, change: Record<string, unknown>) => setPlan(p => ({ ...p, steps: p.steps.map((s, i) => i === index ? { ...s, ...change } as ProductionStep : s) }));
 const textInput = (index: number, key: string, label: string, value: unknown, numeric = false) => <label>{label}{numeric ? <NumberField className={field} value={typeof value === "number" ? value : null} onChange={n => patch(index, { [key]: n })} onClear={() => patch(index, { [key]: undefined })} /> : <input className={field} type="text" value={value === undefined ? "" : String(value)} onChange={e => patch(index, { [key]: e.target.value })} />}</label>;
 return <form className="space-y-6" onSubmit={e => { e.preventDefault(); setError(""); void save(plan).catch(e => setError(errorSentence(e))); }}><h2 className="text-base font-semibold">{initial ? `Save version ${initial.version + 1}` : "New test plan"}</h2><label>Plan name<input className={field} required value={plan.name} onChange={e => setPlan({ ...plan, name: e.target.value })} /></label><ProductionRefPicker slug={slug} label="Product" profile="stock-material" value={plan.product} onChange={product => setPlan({ ...plan, product })} /><ProductionRefPicker slug={slug} label="Board revision (optional)" value={plan.board_revision} onChange={board_revision => setPlan({ ...plan, board_revision })} /><ProductionRefPicker slug={slug} label="Customer (optional)" value={plan.customer} onChange={customer => setPlan({ ...plan, customer })} /><label>When a check fails<select className={field} value={plan.on_fail} onChange={e => setPlan({ ...plan, on_fail: e.target.value as "stop" | "continue" })}><option value="stop">Stop and turn supplies off</option><option value="continue">Continue to collect the remaining checks</option></select></label>
 <SeatAndCamera plan={plan} onChange={change => setPlan({ ...plan, ...change })} />
 <fieldset className="space-y-3"><legend>Instruments</legend>{Object.entries(plan.instruments).map(([name, ref]) => <div key={name} className="rounded border border-line p-3"><strong>{name}</strong><p className="break-words text-sm">{fleet.data?.connections.find(c => c.connection_id === ref.connection_id)?.label || "Disconnected instrument"} · {ref.device_id}</p><label><input type="checkbox" checked={plan.controlled_instruments.includes(name)} onChange={e => setPlan({ ...plan, controlled_instruments: e.target.checked ? [...plan.controlled_instruments, name] : plan.controlled_instruments.filter(a => a !== name) })} /> Controls an output; always turn it off at the end</label><button type="button" className={button} onClick={() => { const instruments = { ...plan.instruments }; delete instruments[name]; setPlan({ ...plan, instruments, controlled_instruments: plan.controlled_instruments.filter(a => a !== name) }); }}>Remove instrument</button></div>)}<label>Instrument name<input className={field} value={alias} onChange={e => setAlias(e.target.value)} /></label><label>Connected instrument<select className={field} value={binding} onChange={e => setBinding(e.target.value)}><option value="">Choose an instrument</option>{fleet.data?.connections.flatMap(c => c.devices.filter(d => d.station_kind === "bench").map(d => <option key={`${c.connection_id}:${d.id}`} value={JSON.stringify({ connection_id: c.connection_id, device_id: d.id })}>{c.label} · {d.name}</option>))}</select></label><button type="button" className={button} disabled={!binding || !/^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(alias)} onClick={() => setPlan({ ...plan, instruments: { ...plan.instruments, [alias]: JSON.parse(binding) } })}>Add instrument</button></fieldset>
 <h3 className="text-base font-semibold">Ordered checks</h3>{plan.steps.map((step, index) => <fieldset key={step.id} className="min-w-0 rounded border border-line p-4 space-y-3"><legend>{index + 1}. {STEP_KIND_LABEL[step.kind]}</legend>{textInput(index, "name", "Check name", step.name)}{textInput(index, "timeout_ms", "Timeout (ms)", step.timeout_ms, true)}<label>When this check fails<select className={field} value={step.on_fail ?? "plan"} onChange={e => patch(index, { on_fail: e.target.value === "plan" ? undefined : e.target.value })}><option value="plan">Use plan setting</option><option value="stop">Stop</option><option value="continue">Continue</option></select></label>
 {(step.kind === "instrument" || step.kind === "capture") && <label>Instrument<select className={field} value={step.instrument} onChange={e => patch(index, { instrument: e.target.value })}><option value="">Choose an instrument</option>{Object.keys(plan.instruments).map(a => <option key={a}>{a}</option>)}</select></label>}
 {step.kind === "instrument" && <><label>Operation<select className={field} value={step.operation} onChange={e => patch(index, { operation: e.target.value })}>{["measure", "setpoint", "output-on", "output-off"].map(op => <option key={op}>{op}</option>)}</select></label>{step.operation === "measure" ? textInput(index, "quantity", "Quantity", step.quantity) : step.operation === "setpoint" && <>{textInput(index, "voltage", "Voltage (V)", step.voltage, true)}{textInput(index, "current_limit", "Current limit (A)", step.current_limit, true)}</>}</>}
 {step.kind === "capture" && <>{textInput(index, "channels", "Channels (comma separated)", step.channels)}{textInput(index, "sample_rate", "Sample rate (Hz)", step.sample_rate, true)}{textInput(index, "duration_ms", "Capture duration (ms)", step.duration_ms, true)}{textInput(index, "trigger", "Trigger", step.trigger)}<label>Decoder<select className={field} value={step.decoder ?? ""} onChange={e => patch(index, { decoder: e.target.value || undefined })}><option value="">No decoder</option>{["uart", "i2c", "spi", "can", "onewire"].map(v => <option key={v}>{v}</option>)}</select></label></>}
 {(step.kind === "serial" || step.kind === "program" || step.kind === "probe" || step.kind === "pin") && textInput(index, "device", "Station device name", step.device)}
 {step.kind === "serial" && <>{textInput(index, "baud_rate", "Baud rate", step.baud_rate, true)}{textInput(index, "write", "Send (leave blank to only read)", step.write)}<label>Line ending<select className={field} value={step.ending} onChange={e => patch(index, { ending: e.target.value })}>{["none", "lf", "cr", "crlf"].map(v => <option key={v}>{v}</option>)}</select></label><label><input type="checkbox" checked={step.serial_from_value} onChange={e => patch(index, { serial_from_value: e.target.checked })} /> Read the board serial from this reply</label></>}
 {step.kind === "program" && <><label>Programmer<select className={field} value={step.tool} onChange={e => patch(index, { tool: e.target.value, parameters: {} })}>{PROGRAMMERS.map(v => <option key={v}>{v}</option>)}</select></label><ProductionFilePicker slug={slug} label="Customer firmware" value={step.firmware.file_id} pin={pin} onChange={firmware => patch(index, { firmware })} /><p className="break-all text-sm">SHA-256: {step.firmware.sha256 || "Choose a firmware file"}</p>{(step.tool === "esptool" || step.tool === "probe-rs") && <label>Chip<input className={field} value={String(step.parameters.chip ?? "")} onChange={e => patch(index, { parameters: { ...step.parameters, chip: e.target.value } })} /></label>}{step.tool === "esptool" && <label>Flash offset<NumberField className={field} integer min={0} value={typeof step.parameters.offset === "number" ? step.parameters.offset : 0} onChange={n => patch(index, { parameters: { ...step.parameters, offset: n } })} /></label>}{step.tool === "avrdude" && ["part", "programmer"].map(key => <label key={key}>{key}<input className={field} value={String(step.parameters[key] ?? "")} onChange={e => patch(index, { parameters: { ...step.parameters, [key]: e.target.value } })} /></label>)}{step.tool === "pyocd" && <label>Target<input className={field} value={String(step.parameters.target ?? "")} onChange={e => patch(index, { parameters: { ...step.parameters, target: e.target.value } })} /></label>}<ProgramChecks step={step} onChange={change => patch(index, change)} /></>}
 {step.kind === "pin" && <PinAction step={step} onChange={change => patch(index, change)} />}
 {step.kind === "probe" && <ProbeAction step={step} programSteps={plan.steps.slice(0, index).filter(s => s.kind === "program")} onChange={change => patch(index, change)} />}
 {step.kind === "operator" && <>{textInput(index, "prompt", "Operator prompt", step.prompt)}<label>Answer<select className={field} value={step.response} onChange={e => patch(index, { response: e.target.value })}>{["pass-fail", "number", "text", "scan"].map(v => <option key={v}>{v}</option>)}</select></label><ProductionFilePicker slug={slug} label="Reference photo (optional)" value={step.image_file_id} pin={pin} onChange={f => patch(index, { image_file_id: f.file_id })} /><label><input type="checkbox" checked={step.photo_required} onChange={e => patch(index, { photo_required: e.target.checked })} /> Require a photo of this unit</label><label><input type="checkbox" checked={step.serial_from_value} onChange={e => patch(index, { serial_from_value: e.target.checked })} /> Use this answer as the board serial</label></>}
 {step.kind === "wait" && textInput(index, "duration_ms", "Wait duration (ms)", step.duration_ms, true)}
 {step.kind === "script" && <><label>Framework<select className={field} value={step.framework} onChange={e => patch(index, { framework: e.target.value })}><option value="python">Python</option><option value="openhtf">OpenHTF</option></select></label><ProductionFilePicker slug={slug} label="Customer test script" value={step.script.file_id} pin={pin} onChange={script => patch(index, { script })} /><p className="break-all text-sm">SHA-256: {step.script.sha256 || "Choose a script"}</p>{textInput(index, "measurement", "Measurement name (optional)", step.measurement)}<label>Approved station devices (comma separated)<input className={field} value={step.devices.join(",")} onChange={e => patch(index, { devices: e.target.value.split(",").map(v => v.trim()).filter(Boolean) })} /></label><label>Script arguments (JSON){/* DRAFT-OK: the plan editor is itself the draft; this text commits on blur and the editor remounts for each plan version */}<textarea className={field} defaultValue={JSON.stringify(step.args)} onBlur={e => { try { patch(index, { args: JSON.parse(e.target.value) }); setError(""); } catch { setError("Check the script arguments."); } }} /></label></>}
 {step.kind !== "probe" && step.kind !== "pin" && <LimitsEditor value={step.limits} onChange={limits => patch(index, { limits })} />}<div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={index === 0} onClick={() => setPlan({ ...plan, steps: plan.steps.map((s, i) => i === index - 1 ? step : i === index ? plan.steps[index - 1]! : s) })}>Move earlier</button><button type="button" className={button} disabled={index === plan.steps.length - 1} onClick={() => setPlan({ ...plan, steps: plan.steps.map((s, i) => i === index + 1 ? step : i === index ? plan.steps[index + 1]! : s) })}>Move later</button><button type="button" className={button} disabled={plan.steps.length === 1} onClick={() => setPlan({ ...plan, steps: plan.steps.filter(s => s.id !== step.id) })}>Remove check</button></div></fieldset>)}
 <label>Add check<select className={field} value={addKind} onChange={e => setAddKind(e.target.value as ProductionStep["kind"])}>{(Object.keys(STEP_KIND_LABEL) as ProductionStep["kind"][]).map(v => <option key={v} value={v}>{STEP_KIND_LABEL[v]}</option>)}</select></label><button type="button" className={button} onClick={() => setPlan({ ...plan, steps: [...plan.steps, newStep(addKind)] })}>Add check</button>{error && <p role="alert">{error}</p>}<div><button className={button} disabled={busy}>Save new version</button></div></form>;
}

/** Where a raw BIN starts, how the result is checked, the AVR fuses and the
 *  unit's own serial: the choices a program step carries beyond its file. */
function ProgramChecks({ step, onChange }: { step: Extract<ProductionStep, { kind: "program" }>; onChange: (change: Record<string, unknown>) => void }) {
 const [address, setAddress] = useState(step.unit_write ? `0x${step.unit_write.address.toString(16)}` : "0x");
 const [start, setStart] = useState(step.load_address !== undefined ? `0x${step.load_address.toString(16)}` : "");
 const readHex = (text: string) => (/^0x[0-9a-f]{1,8}$/i.test(text.trim()) ? parseInt(text.trim(), 16) : undefined);
 const avr = step.tool === "avrdude";
 return <div className="space-y-3">
  {step.tool !== "esptool" && <label>Start address of a BIN image (hex)<input className={field} placeholder="0x08000000" value={start} onChange={e => { setStart(e.target.value); onChange({ load_address: readHex(e.target.value) }); }} /></label>}
  <label>Check the result<select className={field} value={step.verify ?? "tool"} onChange={e => onChange({ verify: e.target.value })}><option value="readback">Read every byte back and compare with the image</option><option value="tool">The programmer's own verify</option></select></label>
  <label className="flex items-center gap-2"><input type="checkbox" checked={step.erase === "chip"} onChange={e => onChange({ erase: e.target.checked ? "chip" : undefined })} />Erase the whole chip first</label>
  {avr && <fieldset className="space-y-2"><legend>Fuses (written, then read back)</legend>{AVR_FUSES.map(fuse => <label key={fuse}>{fuse}<input className={field} placeholder="0xFF, or leave blank" value={step.fuses?.[fuse] ?? ""} onChange={e => { const rest = { ...step.fuses }; if (e.target.value) rest[fuse] = e.target.value; else delete rest[fuse]; onChange({ fuses: Object.keys(rest).length ? rest : undefined }); }} /></label>)}</fieldset>}
  <label className="flex items-center gap-2"><input type="checkbox" checked={!!step.unit_write} onChange={e => onChange({ unit_write: e.target.checked ? { address: readHex(address) ?? 0, length: 16, memory: avr ? "eeprom" : "flash" } : undefined })} />Write this unit's serial to the board</label>
  {step.unit_write && <>
   <label>Serial address (hex)<input className={field} value={address} onChange={e => { setAddress(e.target.value); const n = readHex(e.target.value); if (n !== undefined) onChange({ unit_write: { ...step.unit_write, address: n } }); }} /></label>
   <label>Bytes reserved for it<NumberField className={field} integer min={1} max={64} value={step.unit_write.length} onChange={n => onChange({ unit_write: { ...step.unit_write, length: n } })} /></label>
   <p className="text-sm">{avr ? "Written to EEPROM" : "Written to flash, outside the firmware image"}, as plain text padded with zeros, then read back.</p>
  </>}
 </div>;
}

type ProbeStep = Extract<ProductionStep, { kind: "probe" }>;
type Action = ProbeStep["action"];
const PROBE_OPS: Record<Action["op"], string> = { identify: "Check the chip's IDCODE", read: "Read a register or address", write: "Write a register or address", reset: "Reset the target", run: "Run on-target test firmware" };
function newAction(op: Action["op"]): Action {
 switch (op) {
  case "identify": return { op, expect: "0x" };
  case "read": return { op, address: 0, width: 32, expect: "0x" };
  case "write": return { op, address: 0, width: 32, value: "0x" };
  case "reset": return { op, halt: false };
  case "run": return { op, channel: "rtt", reset_first: true, done: "DONE", baud_rate: 115200, checks: [] };
 }
}

/** What the probe does on the target, and what it must read back. */
function ProbeAction({ step, programSteps, onChange }: { step: ProbeStep; programSteps: ProductionStep[]; onChange: (change: Record<string, unknown>) => void }) {
 const action = step.action, set = (change: Record<string, unknown>) => onChange({ action: { ...action, ...change } });
 const [address, setAddress] = useState("address" in action ? `0x${action.address.toString(16)}` : "0x");
 const word = (key: string, label: string, value: string | undefined, placeholder = "0x00000000") => <label>{label}<input className={field} placeholder={placeholder} value={value ?? ""} onChange={e => set({ [key]: e.target.value || undefined })} /></label>;
 return <div className="space-y-3">
  <label>Probe software<select className={field} value={step.tool} onChange={e => onChange({ tool: e.target.value, ...(e.target.value === "probe-rs" && action.op === "identify" ? { action: newAction("read") } : e.target.value === "probe-rs" && action.op === "reset" ? { action: { ...action, halt: false } } : {}) })}>{PROBES.map(v => <option key={v}>{v}</option>)}</select></label>
  {step.tool !== "openocd" && <label>Target chip<input className={field} placeholder={step.tool === "probe-rs" ? "STM32F103C8" : "stm32f103rc"} value={step.target ?? ""} onChange={e => onChange({ target: e.target.value || undefined })} /></label>}
  {step.tool === "openocd" && <p className="text-sm">OpenOCD uses the probe and target configuration the owner saved at the station.</p>}
  <label>Action<select className={field} value={action.op} onChange={e => { const next = newAction(e.target.value as Action["op"]); setAddress("0x"); onChange({ action: next }); }}>{(Object.keys(PROBE_OPS) as Action["op"][]).filter(op => op !== "identify" || step.tool !== "probe-rs").map(op => <option key={op} value={op}>{PROBE_OPS[op]}</option>)}</select></label>
  {action.op === "identify" && <>{word("expect", "Expected IDCODE (hex)", action.expect, "0x1ba01477")}{word("mask", "Bits that must match (hex, optional)", action.mask, "0xffffffff")}</>}
  {(action.op === "read" || action.op === "write") && <>
   <label>Address (hex)<input className={field} value={address} onChange={e => { setAddress(e.target.value); if (/^0x[0-9a-f]{1,8}$/i.test(e.target.value.trim())) set({ address: parseInt(e.target.value.trim(), 16) }); }} /></label>
   <label>Width<select className={field} value={action.width} onChange={e => set({ width: Number(e.target.value) })}>{[8, 16, 32].map(w => <option key={w} value={w}>{w} bits</option>)}</select></label>
   {action.op === "read" ? word("expect", "Expected value (hex)", action.expect) : word("value", "Value to write, then read back (hex)", action.value)}
   {word("mask", "Bits that must match (hex, optional)", action.mask, "0xffffffff")}
  </>}
  {action.op === "reset" && step.tool !== "probe-rs" && <label className="flex items-center gap-2"><input type="checkbox" checked={action.halt} onChange={e => set({ halt: e.target.checked })} />Halt the core after reset</label>}
  {action.op === "run" && <>
   <label>The firmware prints over<select className={field} value={action.channel} onChange={e => set({ channel: e.target.value })}>{PROBE_CHANNELS.filter(c => c !== "semihosting" || step.tool === "openocd").map(c => <option key={c} value={c}>{c === "rtt" ? "RTT" : c === "uart" ? "UART" : "Semihosting"}</option>)}</select></label>
   {action.channel === "uart" && <><label>Station serial port name<input className={field} value={action.uart_device ?? ""} onChange={e => set({ uart_device: e.target.value || undefined })} /></label><label>Baud rate<NumberField className={field} integer min={1} value={action.baud_rate} onChange={n => set({ baud_rate: n })} /></label></>}
   {action.channel === "rtt" && step.tool === "openocd" && <RttSearch value={action.rtt_search} onChange={rtt_search => set({ rtt_search })} />}
   {action.channel === "rtt" && step.tool === "probe-rs" && <label>Read RTT symbols from<select className={field} value={action.symbols_from ?? ""} onChange={e => set({ symbols_from: e.target.value || undefined })}><option value="">Choose the program step that flashed the ELF</option>{programSteps.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
   <label className="flex items-center gap-2"><input type="checkbox" checked={action.reset_first} onChange={e => set({ reset_first: e.target.checked })} />Reset the target first, so the tests run from the start</label>
   <label>End line<input className={field} value={action.done} onChange={e => set({ done: e.target.value })} /></label>
   <p className="text-sm">The firmware prints one line per check, like <code>ADC_VREF 1.198 V PASS</code>, then the end line. A failed line, a missing required check or no end line fails the step.</p>
   <fieldset className="space-y-3"><legend>Checks the plan requires</legend>{action.checks.map((check, n) => <div key={n} className="rounded border border-line p-3 space-y-2">
    <label>Line name<input className={field} value={check.name} onChange={e => set({ checks: action.checks.map((c, i) => i === n ? { ...c, name: e.target.value } : c) })} /></label>
    <label className="flex items-center gap-2"><input type="checkbox" checked={check.required} onChange={e => set({ checks: action.checks.map((c, i) => i === n ? { ...c, required: e.target.checked } : c) })} />Fail when the firmware does not report it</label>
    <LimitsEditor value={check.limits} none="The firmware's own PASS" onChange={limits => set({ checks: action.checks.map((c, i) => i === n ? { ...c, limits } : c) })} />
    <button type="button" className={button} onClick={() => set({ checks: action.checks.filter((_, i) => i !== n) })}>Remove this check</button>
   </div>)}<button type="button" className={button} onClick={() => set({ checks: [...action.checks, { name: "", required: true }] })}>Add a required check</button></fieldset>
  </>}
 </div>;
}

/** The RAM range OpenOCD scans for the RTT control block. */
function RttSearch({ value, onChange }: { value?: { address: number; size: number }; onChange: (value?: { address: number; size: number }) => void }) {
 const [start, setStart] = useState(value ? `0x${value.address.toString(16)}` : "0x20000000");
 const commit = (text: string, size: number) => { if (/^0x[0-9a-f]{1,8}$/i.test(text.trim())) onChange({ address: parseInt(text.trim(), 16), size }); };
 return <fieldset className="space-y-2"><legend>Where OpenOCD looks for RTT</legend>
  <label>RAM start (hex)<input className={field} value={start} onChange={e => { setStart(e.target.value); commit(e.target.value, value?.size ?? 0x5000); }} /></label>
  <label>Bytes to search<NumberField className={field} integer min={16} value={value?.size ?? 0x5000} onChange={n => commit(start, n)} /></label>
 </fieldset>;
}

type PinStep = Extract<ProductionStep, { kind: "pin" }>;
type Pin = PinStep["action"];
const PIN_OPS: Record<Pin["op"], string> = { set: "Set a pin high or low", pulse: "Pulse a pin", pwm: "Drive PWM", read: "Read a level", count: "Count edges", frequency: "Measure frequency", duty: "Measure duty cycle", interval: "Time one edge to another" };
function newPin(op: Pin["op"], pin: string): Pin {
 switch (op) {
  case "set": return { op, pin, level: "high" };
  case "pulse": return { op, pin, level: "high", width_us: 1000 };
  case "pwm": return { op, pin, frequency_hz: 1000, duty_percent: 50 };
  case "read": return { op, pin, expect: "high" };
  case "count": return { op, pin, edge: "rising", window_ms: 1000 };
  case "frequency": case "duty": return { op, pin, window_ms: 1000 };
  case "interval": return { op, from: pin, from_edge: "rising", to: "", to_edge: "rising", drive: false, window_ms: 1000 };
 }
}

/** What the fixture does with a pin the jig names, and the range a measurement must land in. */
function PinAction({ step, onChange }: { step: PinStep; onChange: (change: Record<string, unknown>) => void }) {
 const action = step.action, set = (change: Record<string, unknown>) => onChange({ action: { ...action, ...change } });
 const unit = action.op in PIN_UNITS ? PIN_UNITS[action.op as keyof typeof PIN_UNITS] : undefined, range = step.limits?.kind === "range" ? step.limits : undefined;
 const name = (key: string, label: string, value: string) => <label>{label}<input className={field} placeholder="LID_CLOSED" value={value} onChange={e => set({ [key]: e.target.value })} /></label>;
 const level = (key: string, label: string, value: string) => <label>{label}<select className={field} value={value} onChange={e => set({ [key]: e.target.value })}><option value="high">High</option><option value="low">Low</option></select></label>;
 const number = (key: string, label: string, value: number, min: number) => <label>{label}<NumberField className={field} min={min} value={value} onChange={n => set({ [key]: n })} /></label>;
 const edge = (key: string, label: string, value: string, both = false) => <label>{label}<select className={field} value={value} onChange={e => set({ [key]: e.target.value })}>{PIN_EDGES.filter(e => both || e !== "both").map(e => <option key={e} value={e}>{e === "rising" ? "Rising" : e === "falling" ? "Falling" : "Both"}</option>)}</select></label>;
 return <div className="space-y-3">
  <label>Action<select className={field} value={action.op} onChange={e => { const op = e.target.value as Pin["op"], next = PIN_UNITS[op as keyof typeof PIN_UNITS]; onChange({ action: newPin(op, "pin" in action ? action.pin : action.from), limits: next ? { kind: "range", unit: next } : undefined }); }}>{(Object.keys(PIN_OPS) as Pin["op"][]).map(op => <option key={op} value={op}>{PIN_OPS[op]}</option>)}</select></label>
  {action.op !== "interval" && name("pin", "Pin name on the jig", action.pin)}
  {action.op === "set" && level("level", "Level", action.level)}
  {action.op === "pulse" && <>{level("level", "Pulse to", action.level)}{number("width_us", "Width (microseconds)", action.width_us, 1)}</>}
  {action.op === "pwm" && <>{number("frequency_hz", "Frequency (Hz)", action.frequency_hz, 1)}{number("duty_percent", "Duty (%)", action.duty_percent, 0)}</>}
  {action.op === "read" && level("expect", "Expected level", action.expect)}
  {action.op === "count" && edge("edge", "Count", action.edge, true)}
  {action.op === "interval" && <>{name("from", "From pin", action.from)}{edge("from_edge", "From edge", action.from_edge)}<label className="flex items-center gap-2"><input type="checkbox" checked={action.drive} onChange={e => set({ drive: e.target.checked })} />The fixture makes this edge itself</label>{name("to", "To pin", action.to)}{edge("to_edge", "To edge", action.to_edge)}</>}
  {"window_ms" in action && number("window_ms", action.op === "interval" ? "Wait at most (ms)" : "Measure for (ms)", action.window_ms, 10)}
  {unit && <fieldset className="space-y-2"><legend>Pass range ({unit})</legend><label>Minimum<NumberField className={field} value={range?.min ?? null} onChange={n => onChange({ limits: { kind: "range", unit, max: range?.max, min: n } })} onClear={() => onChange({ limits: { kind: "range", unit, max: range?.max } })} /></label><label>Maximum<NumberField className={field} value={range?.max ?? null} onChange={n => onChange({ limits: { kind: "range", unit, min: range?.min, max: n } })} onClear={() => onChange({ limits: { kind: "range", unit, min: range?.min } })} /></label></fieldset>}
  <p className="text-sm">Pin names come from the jig's wiring. The fixture releases every pin when the run ends.</p>
 </div>;
}

/** The check every hardware step waits for, and the bench camera evidence the plan asks for. */
function SeatAndCamera({ plan, onChange }: { plan: ProductionPlan; onChange: (change: Partial<ProductionPlan>) => void }) {
 const seats = plan.steps.filter(s => s.kind === "pin" && s.action.op === "read" || s.kind === "operator" && s.response === "pass-fail");
 return <fieldset className="space-y-3"><legend>Before anything is switched on</legend>
  <label>Jig closed and board seated<select className={field} value={plan.seated_step ?? ""} onChange={e => onChange({ seated_step: e.target.value || undefined })}><option value="">No seated check</option>{seats.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
  <p className="text-sm">Every check that powers, drives, programs or writes the board comes after this one, and is skipped when it does not pass. A plan that drives fixture pins needs it.</p>
  <label className="flex items-center gap-2"><input type="checkbox" checked={!!plan.camera} onChange={e => onChange({ camera: e.target.checked ? { frames: true, clip_on_fail_s: 5 } : undefined })} />Keep bench camera frames at the start and after every check</label>
  {plan.camera && <label>Clip of each failure (seconds before it, 0 for none)<NumberField className={field} integer min={0} max={10} value={plan.camera.clip_on_fail_s} onChange={n => onChange({ camera: { frames: true, clip_on_fail_s: n } })} /></label>}
 </fieldset>;
}
