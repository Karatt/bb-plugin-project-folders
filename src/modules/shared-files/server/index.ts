import { makeThreadTabsRepository } from "./repositories/thread-tabs";
import { sharedFilesHandlers } from "./handlers/shared-files";
import { makeSharedFilesService } from "./services/shared-files";

export { sharedFilesRpc } from "../contract";
export { makeSharedFilesService } from "./services/shared-files";
export type {
  SharedFilesRepository,
  SharedFilesThreadRow,
} from "./repositories/thread-tabs";

interface SdkLike {
  threads: Parameters<typeof makeThreadTabsRepository>[0];
  subscribe?(args: {
    event: "thread:changed";
    callback: (event: {
      id?: string | undefined;
      changes: readonly string[];
    }) => void;
  }): () => void;
}

/** Public server assembly for the module; server.ts wires only this entry point. */
export function createSharedFilesModule(sdk: SdkLike) {
  const service = makeSharedFilesService(makeThreadTabsRepository(sdk.threads));
  let unsubscribe: (() => void) | undefined;
  // From the first request on: with the setting off nothing listens.
  function listen() {
    unsubscribe ??= sdk.subscribe?.({
      event: "thread:changed",
      callback: ({ id, changes }) => {
        if (!id || !changes.includes("tabs-changed")) return;
        // Only keeps remembered revisions current; every write re-reads the tabs.
        service.refresh(id).catch(() => undefined);
      },
    });
  }
  return {
    handlers: sharedFilesHandlers({
      pull: (input) => {
        listen();
        return service.pull(input);
      },
      changed: (input) => {
        listen();
        return service.changed(input);
      },
    }),
    service,
    dispose: () => unsubscribe?.(),
  };
}
