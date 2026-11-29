// The ONE image picker and the ONE intake behind it, rendered by the scan
// inbox and by the home dashboard's Photos tile (#3042).
//
// The owner: "I often take pictures with my phone camera, like of a label on
// a computer monitor/TV, and later need to upload them to Cobblr. Right now
// the best/only way is to go to the scan inbox and then use the photo
// selector there. I need an additional faster way." The picker was the
// inbox's own hidden input, and the upload behind it (one session for the
// selection, one photo scan per file, the identify running server-side) was
// the inbox's own function; a second door would have meant a second copy of
// both, and the two would drift. So the input is one component with one
// `accept` and `multiple`, and the intake is one hook: what a drop, a paste,
// the inbox's button and the dashboard's tile hand it, it routes the same
// way (images as photos, a PDF or CSV as a receipt, the ask only for a
// workspace with no AI that can look at an image; UploadKindSheet).
//
// Two session shapes, because the two doors mean different things: the
// inbox clusters its uploads into the standing upload session ("inbox");
// the dashboard's tile mints a FRESH session for each selection and hands
// its id back, so the page can open the inbox with exactly those photos in
// view.

import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorSentence, usePasteImage, useToast } from "@cobblr/platform-web";
import { api, ApiError } from "../lib/api";
import { resolveSessionBatch } from "../lib/scanSession";
import { classifyFiles } from "../pages/omniIntake";
import { UploadKindSheet } from "./UploadKindSheet";
import { scanInboxKeys } from "../lib/scan-inbox-keys";
import { addKeptPicture, addPending, dropPending, expirePending, openPendingDoor, pulseRow, setPictureRetry, updatePending, wasTakenBack } from "../lib/pendingPictures";
import { captureKeys, captureScanBody, pickedCapture, type Capture } from "../lib/scanCapture";
import { forgetShot, keepShot, keptShots } from "../lib/keptShots";
import { KEEP_AS_PURCHASE_SENTENCE, useKeepAsPurchase } from "../pages/KeepAsPurchase";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import { decodeBarcodeImage } from "../lib/decode-barcode-image";

/** What the picker takes: a picture, or a receipt as a PDF or a CSV. One
 *  string, so no door can accept less than another. */
export const SCAN_PICKER_ACCEPT = "image/*,application/pdf,.csv,text/csv";

/** The hidden file input every door opens with `.click()`. Multi-select;
 *  resets itself so the same file can be picked twice in a row. */
export const ScanPickerInput = forwardRef<HTMLInputElement, { onFiles: (files: File[]) => void; testId?: string }>(function ScanPickerInput(
  { onFiles, testId },
  ref,
) {
  // A picture pasted where the picker sits takes the same path as one chosen
  // (the one paste door: usePasteImage). The dashboard's Photos tile had none.
  // The input's ref is the caller's (it opens the picker), so the area is
  // found through a marker beside it: whatever element the picker sits in.
  const marker = useRef<HTMLSpanElement>(null);
  usePasteImage(() => marker.current?.parentElement ?? null, { onFiles, accept: SCAN_PICKER_ACCEPT, multiple: true });
  return (
    <>
    <span ref={marker} hidden />
    <input
      ref={ref}
      type="file"
      accept={SCAN_PICKER_ACCEPT}
      multiple
      className="hidden"
      data-testid={testId ?? "scan-photo-picker"}
      onChange={(e) => {
        const fs = Array.from(e.target.files ?? []);
        e.target.value = "";
        if (fs.length) onFiles(fs);
      }}
    />
    </>
  );
});

export interface ScanIntakeOptions {
  /** The session the photos join. "inbox": the standing upload session (or
   *  the `?batch=` the page is scoped to); "fresh": a new session for this
   *  selection, minted here. */
  session: "inbox" | "fresh";
  /** The page shows the new row at once, so a toast would only cover the rows
   *  beneath it (#9269). */
  rowSaysSo?: boolean;
  /** The `?batch=` the inbox is scoped to, when it is: uploads join it. */
  batchId?: string | null;
  /** `identify_available` from /ai-status, for the one case that asks. */
  identifyAvailable?: boolean;
  /** Called once the whole selection is in, with the session it landed in
   *  (null when the batch could not be minted) and how many made it. */
  onDone?: (result: { batchId: string | null; ok: number }) => void;
}

export interface ScanIntake {
  /** Hand it what a person picked, dropped or pasted; it routes by type.
   *  `door` says which, so the acknowledgement names what they did. */
  takeFiles: (files: File[], door?: "paste" | "drop" | "pick") => void;
  uploadPhotos: (files: File[]) => Promise<void>;
  uploadReceipt: (file: File) => Promise<void>;
  /** A stored receipt file through the parser, with the duplicate offer. */
  importReceiptFile: (fileId: string, force: boolean) => Promise<void>;
  uploading: boolean;
  /** {done,total} across a multi-photo selection; null when idle or single. */
  uploadProgress: { done: number; total: number } | null;
  /** The "a photo, or a receipt?" ask, mounted by the caller wherever its
   *  sheets go; renders nothing while the workspace can look at an image. */
  sheet: ReactNode;
}

/** A personal document refused from the shared upload WITH what was read:
 *  its card is already open on the personal path (sendUpload raised it), so
 *  nothing failed. A refusal with nothing read (too large to check here)
 *  opened no card, and is still said. */
function isPersonalDocument(e: unknown): boolean {
  return e instanceof ApiError && e.code === "personal_document" && (e.details as { personalCardOpened?: boolean } | undefined)?.personalCardOpened === true;
}

export function useScanIntake(slug: string, opts: ScanIntakeOptions): ScanIntake {
  const qc = useQueryClient();
  const toast = useToast();
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  // Images the door was handed and has not routed yet (#2882).
  const [askKindFor, setAskKindFor] = useState<File[]>([]);
  // The same selection arriving twice must not become two sessions: the
  // handler is bound to more than one element on the inbox, and a
  // double-tapped tile costs the same duplicate (reported 2026-08-19).
  const lastTakeRef = useRef<{ key: string; at: number }>({ key: "", at: 0 });

  const invalidate = () => void qc.invalidateQueries({ queryKey: scanInboxKeys.all(slug) });
  const keepAsPurchase = useKeepAsPurchase(slug);

  // One picture, from the moment it is chosen until it is in the inbox: a
  // capture (lib/scanCapture.ts) whose writes carry its own keys, so a try
  // after a lost answer is the same write and the server answers it from the
  // first (#9678). A try that fails keeps the capture on this device, where
  // its card offers it again after a reload (lib/keptShots.ts).
  async function sendPicture(capture: Capture, key: string): Promise<"added" | "receipt" | "gone"> {
    const keys = captureKeys(capture);
    try {
      const signal = openPendingDoor(key, () => void uploadPhotos([capture.file]));
      setPictureRetry(key, () => void tryAgain(capture, key));
      if (!capture.fileId) capture.fileId = (await api.uploadFile(slug, capture.file, { signal, idempotencyKey: keys.upload })).id;
      const fileId = capture.fileId;
      // Taken back as the upload finished: nothing was made from it (#9271).
      if (wasTakenBack(key)) {
        void forgetShot(slug, capture.id);
        void api.takeBackScanPicture(slug, { file_id: fileId }).catch(() => {});
        return "gone";
      }
      updatePending(slug, key, { stage: "reading", fileId });
      // A code in the picture says what it is, for free and with no AI:
      // read it the way the camera does, and scan that code with the
      // picture kept as the scan's photo (#8877). A picture with no code
      // in it, or one the decoder cannot open, is a photo as before. Read
      // once: a retry sends the scan the first try sent.
      if (capture.code === undefined) capture.code = await decodeBarcodeImage(capture.file).catch(() => null);
      if (wasTakenBack(key)) {
        void forgetShot(slug, capture.id);
        return "gone";
      }
      const scanned = await api.scanBarcode(slug, captureScanBody({ ...capture, fileId }), { idempotencyKey: keys.scan });
      void forgetShot(slug, capture.id);
      // Its answer came after the X: the row goes the way a discard goes, and
      // nothing here says it was added (#9271).
      if (wasTakenBack(key)) {
        if (!scanned.duplicate_of_recent) void api.takeBackScanPicture(slug, { item_id: scanned.id }).then(invalidate).catch(() => {});
        return "gone";
      }
      if (scanned.duplicate_of_recent) {
        // The same picture was added a moment ago: one item, not two.
        dropPending(slug, key);
        pulseRow(scanned.id);
        toast.action("Already added just now.", {
          actionLabel: "Add another copy",
          duration: 10000,
          onAction: () => {
            void api
              .scanBarcode(slug, { source_kind: "photo", image_file_id: fileId, scan_batch_id: capture.batchId ?? undefined, allow_duplicate: true })
              .then(() => invalidate())
              .catch((e) => toast.error(errorSentence(e)));
          },
        });
        return "gone";
      }
      updatePending(slug, key, { rowId: scanned.id });
      expirePending(slug, key, 30_000);
      // Reveal each as it lands, so a long selection fills in progressively.
      invalidate();
      return (scanned.suggested_metadata as { reading_receipt?: boolean } | null)?.reading_receipt ? "receipt" : "added";
    } catch (e) {
      if (wasTakenBack(key)) {
        void forgetShot(slug, capture.id);
        return "gone";
      }
      // A personal document is not a failure: the upload door already
      // opened its card on the personal path (sendUpload), so the picture
      // just leaves the inbox, with no error beside the card that read it.
      if (isPersonalDocument(e)) {
        void forgetShot(slug, capture.id);
        dropPending(slug, key);
        return "gone";
      }
      // What the try settled is kept with it, so the next try sends the same.
      updatePending(slug, key, { stage: "failed" });
      // A device that would not keep it says so on its card (#4115).
      void keepShot(slug, capture).then((kept) => updatePending(slug, key, { unkept: !kept }));
      toast.error(`${capture.file.name}: ${errorSentence(e)}`);
      throw e;
    }
  }

  async function tryAgain(capture: Capture, key: string) {
    updatePending(slug, key, { stage: "uploading" });
    await sendPicture(capture, key).catch(() => {});
  }

  // Pictures whose save failed before this page was loaded: back as their
  // failed cards, each with its retry (#9678).
  useEffect(() => {
    let live = true;
    void keptShots(slug, "desk").then((kept) => {
      if (!live) return;
      for (const { capture } of kept) {
        const key = addKeptPicture(slug, { file: capture.file, captureId: capture.id });
        if (key) setPictureRetry(key, () => void tryAgain(capture, key));
      }
    });
    return () => {
      live = false;
    };
  }, [slug]);

  async function uploadPhotos(files: File[]) {
    if (files.length === 0) return;
    const multi = files.length > 1;
    setUploading(true);
    if (multi) setUploadProgress({ done: 0, total: files.length });
    let ok = 0;
    let receipts = 0;
    let sessionBatch: string | null = null;
    const captures = files.map((f) => pickedCapture(f));
    // On screen before the upload is, with its stage (#3852): a picture that
    // shows nothing for a few seconds gets pasted again.
    const keys = addPending(slug, captures.map((c) => ({ file: c.file, captureId: c.id })));
    try {
      // One session for the whole selection, resolved ONCE up front, so N
      // photos never scatter into N sessions or race to mint N batches.
      // "inbox": a photo added at the desk joins the standing upload
      // session, not the shelf-walk the camera is in the middle of
      // (reported 2026-08-30). "fresh": this selection is its own session.
      sessionBatch =
        opts.session === "fresh"
          ? await api.createScanBatch(slug).then((b) => b.id).catch(() => null)
          : (opts.batchId ??
            (await resolveSessionBatch(
              slug,
              () => api.createScanBatch(slug).then((b) => b.id).catch(() => null),
              Date.now(),
              "inbox",
            )));
      for (const [i, capture] of captures.entries()) {
        capture.batchId = sessionBatch;
        const sent = await sendPicture(capture, keys[i]!).catch(() => null);
        if (sent === "added" || sent === "receipt") ok++;
        if (sent === "receipt") receipts++;
        if (multi) setUploadProgress({ done: ok, total: files.length });
      }
      // Only a workspace that has said it cannot look at an image is told so;
      // a status still loading reads as "on its way to be looked at".
      const looking = opts.identifyAvailable !== false;
      // A picture the read already knows is a receipt is never announced as a
      // photo being identified: the toast and the row say one thing.
      if (opts.rowSaysSo) {
        // The row is the announcement.
      } else if (ok === 1 && receipts === 1) toast.success("Receipt added - reading its lines");
      else if (ok === 1) toast.success(looking ? "Photo added - AI is identifying it" : "Photo added - name it in the inbox");
      else if (ok > 1) toast.success(looking ? `${ok} photos added as one batch - AI is identifying them` : `${ok} photos added as one batch - name them in the inbox`);
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
    opts.onDone?.({ batchId: sessionBatch, ok });
  }

  // A receipt PDF/photo → core-ai pulls out the line items → one inbox row
  // per item, each triaged into a part below like any other scan.
  async function importReceiptFile(fileId: string, force: boolean) {
    const out = await api.scanReceipt(slug, fileId, { origin: "upload", force });
    if (out.duplicate) {
      const ex = out.existing;
      // Already imported this exact receipt (same vendor + order #). Offer to
      // import it anyway rather than silently duplicating every line.
      toast.action(
        `You already imported this receipt${ex.order_ref ? ` (#${ex.order_ref})` : ""}${ex.vendor ? ` from ${ex.vendor}` : ""} - ${ex.item_count} item${ex.item_count === 1 ? "" : "s"} already in your inbox.`,
        {
          actionLabel: "Import anyway",
          duration: 10000,
          onAction: () => void importReceiptFile(fileId, true),
        },
      );
      return;
    }
    const n = out.receipt.item_count;
    const from = out.receipt.vendor ? ` from ${out.receipt.vendor}` : "";
    const found = `${force ? "Imported" : "Found"} ${n} item${n === 1 ? "" : "s"}${from}`;
    // Lines that do not add up to what was charged are the dangerous kind of
    // nearly-right: each one looks plausible on its own. Say both numbers and
    // let the reader judge, rather than a cheerful count that hides a dropped
    // line or a coupon that never got applied.
    if (out.receipt.lines_reconcile === false && out.receipt.total != null) {
      toast.info(
        `${found}, but they add up to ${formatStoredMoney(out.receipt.lines_total, "amount")} and the receipt says ` +
          `${formatStoredMoney(out.receipt.total, "amount")}. Check for a discount, or a line that did not come through.`,
        { duration: 12000 },
      );
    } else {
      toast.success(`${found} - review below`);
    }
    // Purchases is off: nothing was kept as a purchase, and that is said,
    // with the one tap that turns it on and keeps this one (#3869).
    const sessionId = out.batch_id;
    if (out.purchase?.purchases_off && sessionId) {
      toast.action(KEEP_AS_PURCHASE_SENTENCE, {
        actionLabel: "Turn on Purchases",
        duration: 12000,
        onAction: () => keepAsPurchase.mutate(sessionId),
      });
    }
    invalidate();
  }

  async function uploadReceipt(file: File) {
    setUploading(true);
    try {
      const rec = await api.uploadFile(slug, file, { onDuplicate: "skip" });
      await importReceiptFile(rec.id, false);
    } catch (e) {
      if (isPersonalDocument(e)) return;
      toast.error(errorSentence(e));
    } finally {
      setUploading(false);
    }
  }

  const takeFiles = (files: File[], door: "paste" | "drop" | "pick" = "pick") => {
    const intent = classifyFiles(files);
    if (!intent) return;
    // Name + size + mtime identifies a file well enough for a window this
    // short, and a second later the same file is a deliberate re-add.
    const key = files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join("|");
    const now = Date.now();
    if (key === lastTakeRef.current.key && now - lastTakeRef.current.at < 1000) return;
    lastTakeRef.current = { key, at: now };
    if (intent.photos.length && door !== "pick") {
      // Said the moment it lands, before anything has uploaded.
      const n = intent.photos.length;
      toast.info(`${door === "paste" ? "Pasted" : "Dropped"} ${n} picture${n === 1 ? "" : "s"}: adding ${n === 1 ? "it" : "them"} to the inbox.`);
    }
    const takeSelection = async () => {
      for (const file of intent.receipts) {
        if (door !== "pick") toast.info(`Reading ${file.name}…`);
        await uploadReceipt(file);
      }
      if (intent.photos.length) setAskKindFor(intent.photos);
    };
    void takeSelection();
  };

  const sheet = (
    <UploadKindSheet
      files={askKindFor}
      identifyAvailable={opts.identifyAvailable}
      onPhotos={(files) => void uploadPhotos(files)}
      onReceipt={(file) => void uploadReceipt(file)}
      onClose={() => setAskKindFor([])}
    />
  );

  return { takeFiles, uploadPhotos, uploadReceipt, importReceiptFile, uploading, uploadProgress, sheet };
}
