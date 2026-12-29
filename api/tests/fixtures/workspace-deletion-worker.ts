import { platformDouble } from "@cobblr/platform-contract/test-double";
import { setPlatform } from "@cobblr/platform-contract";
import { registerBackupDriver } from "../../src/platform/backup-destinations.js";
import { hardDeleteOrg } from "../../src/platform/delete-org.js";

setPlatform(platformDouble({ files: { eraseWorkspace: async () => { process.send?.({ stage: "files" }); } } }));
registerBackupDriver({
  id: "deletion-in-flight-recorded", label: "Recorded", available: () => true, configFields: () => [],
  put: async () => { throw new Error("Unexpected publication from deletion worker"); },
  remove: async () => { throw new Error("Workspace deletion must leave the owner's backups alone"); },
});

process.once("message", () => {
  void hardDeleteOrg(process.argv[2]!).then(
    () => process.send?.({ stage: "deleted" }, () => process.exit(0)),
    (error: Error) => process.send?.({ stage: "error", message: error.message }, () => process.exit(1)),
  );
});
process.send?.({ stage: "ready" });
