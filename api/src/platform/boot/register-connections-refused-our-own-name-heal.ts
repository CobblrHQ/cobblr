// A person's AI connection told its model does not exist because the test sent
// our own name for it: a heal pass on the kernel's sweep, never a walk here.
import { bootPass } from "../boot-passes.js";
import { registerPersonalConnectionsRefusedOurOwnNameHeal } from "../heal-connections-refused-our-own-name.js";

export default bootPass({
  name: "registerPersonalConnectionsRefusedOurOwnNameHeal",
  phase: "before-migrations",
  run: () => registerPersonalConnectionsRefusedOurOwnNameHeal(),
});
