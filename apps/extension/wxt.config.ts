import { defineConfig } from "wxt";

export default defineConfig({
  manifest: {
    name: "Tandem",
    description: "Use any website together in real time",
    permissions: ["scripting", "tabs", "storage", "webNavigation"],
    host_permissions: ["<all_urls>"],
  },
});
