import { defineConfig } from "wxt";

export default defineConfig({
  outDir: process.env.TANDEM_TEST_BUILD ? ".output-test" : ".output",
  manifest: {
    name: "Tandem",
    description: "Use any website together in real time",
    permissions: ["scripting", "tabs", "storage", "webNavigation", "offscreen"],
    host_permissions: ["<all_urls>"],
  },
});
