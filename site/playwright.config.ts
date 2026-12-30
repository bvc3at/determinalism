import { defineConfig, devices } from "@playwright/test";

const port = 4322;
/** Address of a Playwright server, for example in Docker. Without it, the installed browser is used. */
const server = process.env.PLAYWRIGHT_SERVER;

export default defineConfig({
  testDir: "test",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  workers: 4,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://localhost:${port}/determinalism/`,
    ...(server && { connectOptions: { wsEndpoint: server, exposeNetwork: "<loopback>" } }),
  },
  webServer: {
    command: `node test/serve.ts ${port}`,
    port,
    reuseExistingServer: false,
  },
});
