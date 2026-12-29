import { bootPass } from "../boot-passes.js";
import { healPublicFieldPublication } from "../heal-public-field-publication.js";

export default bootPass({
  name: "healPublicFieldPublication",
  phase: "after-mount",
  run: () => healPublicFieldPublication(),
});
