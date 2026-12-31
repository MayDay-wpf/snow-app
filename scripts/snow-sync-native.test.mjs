// Run only with the Linux native binding. Each helper process gets a private HOME
// before Rust's process-wide database path is initialized.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { issue, openStore, relay } from "../deploy/snow-sync/server.mjs";
import { synchronize } from "../src/main/snowSync/engine.ts";

const run = async () => {
  const native = (await import("../native/index.cjs")).default;
  const info = await native.initializeAppStorage();
  assert.equal(
    info.databasePath,
    join(process.env.HOME, ".snowapp", "snowapp.db"),
  );
  const [{ directoryId }] = await native.listWorkspaceDirectories();
  if (process.argv[2] === "seed")
    await native.createChatConversation(
      directoryId,
      "Snow Sync test",
      "First device",
    );
  if (process.argv[2] === "continue" || process.argv[2] === "verify") {
    const chats = await native.listChatConversations(directoryId);
    assert.equal(chats.length, 1);
    const { conversationId } = chats[0];
    const history = await native.listChatMessages(conversationId);
    assert.equal(history[0].content, "First device");
    if (process.argv[2] === "continue") {
      assert.equal(history.length, 1);
      await native.storeManualToolExchange({
        directoryId,
        conversationId,
        messages: [{ role: "user", content: "Second device" }],
        toolCalls: [{ name: "sync_history_fixture", argumentsJson: "{}" }],
      });
    } else {
      assert.equal(history.length, 3);
      assert.equal(history[1].content, "Second device");
      assert.match(history[2].toolCallsJson, /sync_history_fixture/);
    }
  }
  writeFileSync(
    join(process.env.HOME, "test.json"),
    JSON.stringify({ directoryId, path: info.databasePath }),
  );
};

if (process.argv[2]) {
  assert.equal(process.platform, "linux");
  assert.equal(process.env.SNOW_TEST_HOME, process.env.HOME);
  await run();
} else
  test(
    "Snow bindings can continue and reload imported history without a provider",
    { skip: process.platform !== "linux" },
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "snow-native-sync-"));
      const db = openStore(join(root, "server.sqlite"));
      const server = relay(db).listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      });
      const passphrase = randomBytes(32).toString("hex");
      function launch(id, action) {
        const home = join(root, id);
        mkdirSync(home, { recursive: true });
        execFileSync(
          process.execPath,
          [fileURLToPath(import.meta.url), action],
          {
            env: {
              ...process.env,
              HOME: home,
              SNOW_TEST_HOME: home,
              XDG_CONFIG_HOME: home,
              XDG_CACHE_HOME: home,
            },
            timeout: 90000,
          },
        );
        return JSON.parse(readFileSync(join(home, "test.json"), "utf8"));
      }
      function prepare(id, action) {
        const { directoryId, path } = launch(id, action);
        const config = {
          url: "http://127.0.0.1:" + server.address().port,
          token: issue(db, id),
          passphrase,
          projects: [{ directoryId, alias: "sync-test" }],
          automatic: false,
        };
        return () => synchronize(config, path);
      }
      const first = prepare("a", "seed"),
        second = prepare("b", "init");
      assert.equal((await first()).pushed, 1);
      assert.equal((await second()).pulled, 1);
      launch("b", "continue");
      assert.equal((await second()).pushed, 1);
      assert.equal((await first()).pulled, 1);
      launch("a", "verify");
    },
  );
