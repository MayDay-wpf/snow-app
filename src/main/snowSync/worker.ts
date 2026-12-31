import { synchronize } from "./engine";
import { SyncHttpError, type SyncConfig } from "./transport";

type Request = { config: SyncConfig; path: string; busy: string[] };

// Pass secrets over the private parent channel, never argv or the environment.
const port = process.parentPort;
port.once("message", async ({ data }) => {
  const { config, path, busy } = data as Request;
  const protectedIds = new Set(busy);
  let invalidated = false;
  port.on("message", () => {
    invalidated = true;
  });
  try {
    const stats = await synchronize(
      config,
      path,
      (id) => invalidated || protectedIds.has(id),
    );
    port.postMessage({ stats });
  } catch (error) {
    // Never return response bodies, native errors or decrypted content to the UI.
    port.postMessage({
      error:
        error instanceof SyncHttpError ||
        (error instanceof Error && error.message === "Project mapping mismatch")
          ? error.message
          : "Sync failed. Check connection, passphrase and local history.",
    });
  }
});
