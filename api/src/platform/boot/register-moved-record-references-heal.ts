import { bootPass } from "../boot-passes.js";
import { registerMovedRecordReferencesHeal } from "../heal-moved-record-references.js";

export default bootPass({
  name: "registerMovedRecordReferencesHeal",
  phase: "before-migrations",
  run: () => registerMovedRecordReferencesHeal(),
});
