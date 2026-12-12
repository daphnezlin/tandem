import { installDispatchingCanvas, installDispatchingHooks } from "@tandem/mirror";

export default defineUnlistedScript(() => {
  installDispatchingHooks(window);
  installDispatchingCanvas(window, { onlyShown: true });
});
