import { installDispatchingHooks } from "@tandem/mirror";

export default defineUnlistedScript(() => {
  installDispatchingHooks(window);
});
