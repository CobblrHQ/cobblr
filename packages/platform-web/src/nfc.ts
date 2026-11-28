import { deviceRefusal } from "./device-refusal";
export interface NfcRecord {
  recordType: string;
  data: DataView;
}

export interface NfcReader {
  write(message: { records: Array<{ recordType: "url"; data: string }> }, options: { signal: AbortSignal }): Promise<void>;
  scan(options: { signal: AbortSignal }): Promise<void>;
  onreading: ((event: { message: { records: NfcRecord[] } }) => void) | null;
  onreadingerror: (() => void) | null;
}

export function isWebNfcAvailable(): boolean {
  return typeof window !== "undefined" && "NDEFReader" in window;
}

export function createNfcReader(): NfcReader {
  const browser = window as unknown as { NDEFReader: new () => NfcReader };
  return new browser.NDEFReader();
}

export function nfcLabelMessage(url: string): { records: Array<{ recordType: "url"; data: string }> } {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("The tag needs a web link.");
  return { records: [{ recordType: "url", data: url }] };
}

export function nfcUrl(records: readonly NfcRecord[]): string | null {
  const record = records.find((r) => r.recordType === "url");
  return record ? new TextDecoder().decode(record.data) : null;
}

export function nfcFailure(error: unknown): string {
  return deviceRefusal(error, "nfc") ?? "";
}
