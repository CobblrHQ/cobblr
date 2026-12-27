import { bootPass } from "../boot-passes.js";
import { registerOldMoveReferencesHeal } from "../heal-old-move-references.js";

export default bootPass({
  name: "registerOldMoveReferencesHeal",
  phase: "after-mount",
  run: () => registerOldMoveReferencesHeal(),
});
