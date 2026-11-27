// A place delete that died between its commit and taking its things out is
// finished by a sweep on the kernel's scheduler, never a walk of its own here.
import { bootPass } from "../boot-passes.js";
import { registerFinishPlaceDeletes } from "../heal-dangling-places.js";

export default bootPass({
  name: "registerFinishPlaceDeletes",
  phase: "before-migrations",
  run: () => registerFinishPlaceDeletes(),
});
