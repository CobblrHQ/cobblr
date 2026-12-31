import { registerLateRulePosts } from "./late-rule-posts.js";
// The printers family (FDM and resin), declared to Digital Fabrication's core
// (core/families.ts): the module part it is, its routes, its resin printers'
// own controls, its print failure detection, and what it registers when the
// api loads and at boot.
// docs/modules/digifab-families.md says what has moved here and what is next.
import { noteCameraOrg } from "./camera/camera-sweep.js";
import { raiseAccessAsk } from "./camera/camera-access-ask.js";
import { unwatchedNoteFor } from "./camera/unwatched.js";
import { oneGrabAtATime } from "./camera/camera-once.js";
import { storedPicture } from "./camera/stored-picture.js";
import type { DigifabFamily } from "../../core/families.js";
import { bambuRouter } from "./api/bambu.js";
import { loadedRouter } from "./api/loaded.js";
import { printerPicturesRouter } from "./api/pictures.js";
import { printingProfilesRouter, registerPickPrinter } from "./api/printing-profiles.js";
import { registerMaterialRecovery } from "./loaded-spools.js";
import { registerPrintDrawRecovery } from "./print-draw.js";
import { registerLoadOnPrinterAction } from "./load-on-printer-action.js";
import { registerFilamentChange, registerFilamentChangeSweep } from "./filament-change-run.js";
import { registerChangeMaterialAction } from "./api/change-material-action.js";
import { registerReadMaterialChangeAction } from "./api/read-material-change-action.js";
import { registerSetMaterialAutoAnswerAction } from "./api/set-material-auto-answer-action.js";
import { filamentChangeRouter } from "./api/filament-change.js";
import { registerSlotQuestionActions } from "./slot-question-actions.js";
import { registerSlotQuestionDelivery } from "./filament-follow.js";
import { noteFirmwareExtrusion } from "./firmware-extrusion.js";
import { registerMakeRecovery } from "./make-recovery.js";
import { registerPrintThis } from "./print-this.js";
import { registerModelReader } from "../../library/model-reader.js";
import { registerKeepModel } from "../../api/keep-model-action.js";
import { registerModelShopping } from "../../api/model-shopping-action.js";
import { printing } from "./printing.js";
import { slicerHostRouter } from "./api/slicer-host.js";
import { registerSlicerSetupAction, slicerSetupRouter } from "./api/slicer-setup.js";
import { bambuLanCameras, readBambuLanAccess, removeBambuLanAccess, writeBambuLanAccess, writeCameraAccess } from "./api/bambu-lan-access.js";
import { bambuLanDriverFor } from "./bambu/bambu-lan.js";
import { failureRouter } from "./api/failure.js";
import { printRulesRouter } from "./api/print-rules.js";
import { purgeOnChangeRouter } from "./api/purge-on-change.js";
import { registerSetPurgeOnChangeAction } from "./api/set-purge-on-change-action.js";
import { timelapseRouter, saveBedClearFor } from "./api/timelapse.js";
import { timelapsesAmong } from "./timelapse/timelapse-service.js";
import { onBedClear, decorateHistoryWith } from "../../print-seams.js";
import { registerSetTimelapseAction } from "./api/set-timelapse-action.js";
import { registerSetPrinterTimelapseAction } from "./api/set-printer-timelapse-action.js";
import { registerListTimelapsesAction } from "./api/list-timelapses-action.js";
import { registerPrintUpdateActions } from "./api/set-print-update-rule-action.js";
import { BambuCloudDriver } from "./bambu/bambu-cloud-driver.js";
import { prepareBambuStartFile } from "./bambu/bambu-prepare-start.js";
import { startBambuPump } from "./bambu/bambu-pump.js";
import { getBambuStatusMap } from "./bambu/bambu-status-store.js";
import { bambuTelemetry } from "./bambu/bambu-telemetry.js";
import { registerAnswerCameraWatchAction } from "./api/answer-camera-watch-action.js";
import { registerFindCameraAction } from "./api/find-camera-action.js";
import { registerReadCameraPictureAction } from "./api/read-camera-picture-action.js";
import { registerSetCameraWatchAction } from "./api/set-camera-watch-action.js";
import { registerCheckForFailureAction } from "./api/check-for-failure-action.js";
import { registerMarkBedClearAction } from "../../api/mark-bed-clear-action.js";
import { registerClearThisBedAction } from "../../api/clear-this-bed-action.js";
import { registerSetBedRemovalAction } from "../../api/set-bed-removal-action.js";
import { registerRecordPartOutcomesAction } from "../../api/record-part-outcomes-action.js";
import { resinRouter } from "./api/resin.js";
import { registerSetFailureDetectionAction } from "./api/set-failure-detection-action.js";
import { registerTestDetectorAction } from "./api/test-detector-action.js";
import { snapmakerRouter } from "./api/snapmaker.js";
import { registerDetectorAdapters } from "./detectors/adapters.js";
import { ownedDeviceRefs } from "./detectors/owned.js";
import { registerDetectorServices } from "./detectors/services.js";
import { ensureFailureWatch } from "./failure-detect.js";
import { registerCameraFeedAndReaders } from "./camera/index.js";
import { cameraFleetFields, cameraFloorFields } from "./camera/fleet-camera.js";
import { floorSpools } from "./floor-spools.js";
import { registerDetectorsToConnectionsHeal } from "./heal-detectors-to-connections.js";
import { controlResinPrinter, registerResinControlAction } from "./resin-controls.js";
import { registerResinPostprocessAction } from "./resin-postprocess.js";
import { resinProcess } from "./resin-process.js";
import "./db.js";
import { printerJoined, printerLeft, printerRenamed } from "./discord-template.js";
import { registerSnapmakerDiscovery } from "./snapmaker.js";

export const printersFamily: DigifabFamily = {
  part: "printers",
  stationKinds: [],
  routes: [
    { path: "/resin", router: resinRouter },
    { path: "/snapmaker", router: snapmakerRouter },
    { path: "/failure", router: failureRouter },
    { path: "/bambu", router: bambuRouter },
    // configurable print-update notifications (channels and rules)
    { path: "/print-rules", router: printRulesRouter },
    // pictures kept while a printer with a camera prints, and the video at the end
    { path: "/timelapse", router: timelapseRouter },
    // a printer's "Purge only when the filament changes" switch
    { path: "/purge-on-change", router: purgeOnChangeRouter },
    // a machine's Printing profile (Services §14.3)
    { path: "/printing-profiles", router: printingProfilesRouter },
    // spools loaded on a printer, by slot
    { path: "/loaded", router: loadedRouter },
    // changing a printer's filament, step by step (#10291)
    { path: "/filament-change", router: filamentChangeRouter },
    // a slicer sends files here as to an OctoPrint server (#10068), and the card that says how
    { path: "/slicer-host", router: slicerHostRouter },
    { path: "/slicer-setup", router: slicerSetupRouter },
    // a printer's latest kept picture, for a program
    { path: "/fleet", router: printerPicturesRouter },
  ],
  // A printer that joins the farm gets its update channel, a renamed one has it renamed, a removed one has it archived.
  async deviceLinkChanged(db, orgId, change) {
    if (change.kind === "joined") await printerJoined(db, orgId, change.link);
    else if (change.kind === "renamed") await printerRenamed(db, orgId, change.link);
    else await printerLeft(db, orgId, change.link);
  },
  register() {
    registerSnapmakerDiscovery();
    registerResinControlAction();
    registerResinPostprocessAction();
    registerTestDetectorAction();
    registerCheckForFailureAction();
    registerMarkBedClearAction();
  registerClearThisBedAction();
  registerSetBedRemovalAction();
  registerRecordPartOutcomesAction();
    registerSetFailureDetectionAction();
    registerSetTimelapseAction();
    onBedClear((orgId, connectionId, deviceId, who) => saveBedClearFor(orgId, connectionId, deviceId, who));
    decorateHistoryWith("timelapse", (db, items) => timelapsesAmong(db as never, items));
    registerSetPrinterTimelapseAction();
    registerSetPurgeOnChangeAction();
    registerChangeMaterialAction();
    registerReadMaterialChangeAction();
    registerSetMaterialAutoAnswerAction();
    registerFilamentChange(); // the room's answers, and the plain load and unload
    registerListTimelapsesAction();
    registerPrintUpdateActions();
    registerAnswerCameraWatchAction();
    registerSetCameraWatchAction();
    registerFindCameraAction();
    registerReadCameraPictureAction();
    registerDetectorServices(); // the in-process print checks as inspect.print built-ins
    registerDetectorAdapters(); // PrintGuard, Obico, a LAN box: adapters on a person's connection
    registerPickPrinter(); // digifab:pick-printer (Services §14.3)
    registerSlicerSetupAction(); // digifab:slicer-setup
    registerPrintThis(); // digifab:print-this, and the slice's completion into the one yes
    registerModelReader(); // a 3MF that lands on a model record credits it, covers it and keeps what it needs
    registerKeepModel(); // digifab:keep-model
    registerModelShopping(); // digifab:model-shopping
  },
  onBoot() {
    registerLateRulePosts();
    // One-shot heal: detectors onto adapter connections (see
    // heal-detectors-to-connections.ts for the retirement condition).
    registerDetectorsToConnectionsHeal();
    // The camera feed: one picture-taker per printer while it prints, whoever started the print, and its
    // readers (the failure watch, which scores each picture and auto-pauses and alerts on a failure; the
    // print-update rules). The sweep finds a joined printer's camera and starts the feed.
    registerCameraFeedAndReaders();
    // Live Bambu cloud telemetry: holds an MQTT subscription per cloud Bambu
    // account and writes real-time temps and progress into digifab_bambu_status.
    startBambuPump();
    // A completed print whose spools could not be drawn is drawn again.
    registerMaterialRecovery();
    registerPrintDrawRecovery();
    registerLoadOnPrinterAction();
    registerSlotQuestionActions();
    registerFilamentChangeSweep(); // an open change goes on after a restart
    registerSlotQuestionDelivery(); // a "which spool?" question whose sending was cut short is sent again
    // Print this and batches pick up where a restart left them.
    registerMakeRecovery();
  },
  // The farm's printers and their material, and a Make's prints (core/printing.ts).
  printing,
  // What a Duet or Klipper counted through its extruders, kept on the job every poll (firmware-extrusion.ts).
  recordPoll: (db, job, raw) => noteFirmwareExtrusion(db, job, raw).catch(() => {}),
  // A Bambu Lab account: telemetry and light, pause and stop over Bambu's cloud.
  connectionDriver: { type: "bambu", build: (cfg, connectionId) => new BambuCloudDriver(cfg, connectionId) },
  // The cloud stream's reading wins on the fleet card while it is fresh.
  fleetLive: (db, connection) => (connection.type === "bambu" ? getBambuStatusMap(db, connection.id) : Promise.resolve(null)),
  deviceTelemetry: (db, connectionId, deviceId) => bambuTelemetry(db, connectionId, deviceId),
  // A Bambu printer with LAN access: files, control and the camera go over the bridge first.
  preferredDriver: (orgId, connectionId, deviceId) => bambuLanDriverFor(orgId, connectionId, deviceId),
  prepareStartFile: (a) => prepareBambuStartFile(a),
  lanCameras: (orgId, connection) => bambuLanCameras(orgId, connection),
  unwatchedOnStart: async (db, orgId, connectionId, deviceId, opts) => {
    const said = await unwatchedNoteFor(db, connectionId, deviceId, opts);
    if (said) await raiseAccessAsk(db, orgId).catch(() => null);
    return said;
  },
  camera: { oneGrab: oneGrabAtATime, storedPicture },
  deviceLan: { read: readBambuLanAccess, write: writeBambuLanAccess, remove: removeBambuLanAccess, writeCamera: writeCameraAccess },
  // A detector marked `owns` runs its printers' watch and camera (the single-owner rule).
  managedDevices: (db) => ownedDeviceRefs(db),
  // Each printer's camera and whether it is watched, and the one-time question, on the floor read.
  fleetCameras: (db) => cameraFleetFields(db),
  floorFields: (db) => cameraFloorFields(db),
  fleetSpools: (orgId, machineIds, viewer) => floorSpools(orgId, machineIds, viewer),
  // A connection was just added: look for its printers' cameras now, not at the next round.
  onConnectionCreated: (orgId) => noteCameraOrg(orgId),
  // A live print: make sure its failure watch is running (a no-op when detection is off).
  onPrinting: (db, orgId, connectionId, deviceId) => ensureFailureWatch(db, orgId, connectionId, deviceId),
  // A resin print: its stock from review to outcome, behind the core's Start.
  process: resinProcess,
  control: {
    noun: "resin printer",
    operations: ["stop", "pause", "resume"],
    stopsWithoutJob: true,
    exclusive: true,
    drives: (driver) => driver.printProcess === "resin",
    run: (db, orgId, driver, deviceId, operation, _params, connectionId) => controlResinPrinter(db, orgId, driver, deviceId, operation, connectionId),
  },
};
