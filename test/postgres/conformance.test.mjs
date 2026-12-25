import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { storeConformance } from "../support/persistence/conformance.mjs";
import { sandbox } from "../support/persistence/real-postgres.mjs";

// Reuse every existing conformance case, including reopen, without editing the
// offline suite. Context-local fixtures remain isolated if concurrency changes.
const fixtures = new AsyncLocalStorage();
storeConformance((name, options, body) => test(name, options, async t => {
  const fixture = await sandbox(t);
  await fixtures.run(fixture, body);
}), {
  name: "real PostgreSQL store",
  open: () => fixtures.getStore().store(),
  reopen: async store => {
    await store.close();
    return fixtures.getStore().store(false);
  },
});
