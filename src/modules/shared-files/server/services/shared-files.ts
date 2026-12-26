import { makeFileLedger } from "../../models/file-ledger";
import {
  fileIdentity,
  identityKey,
  mergeFileTabs,
  removeFileTabs,
  type SharedFileTab,
} from "../../models/file-tabs";
import type {
  SharedFilesRepository,
  SharedFilesTabSnapshot,
  SharedFilesThreadRow,
} from "../repositories/thread-tabs";

export type {
  SharedFilesRepository,
  SharedFilesTabSnapshot,
  SharedFilesThreadRow,
} from "../repositories/thread-tabs";

export interface SharedFilesSyncInput {
  projectId: string;
  threadId: string;
}

export interface SharedFilesChangedInput extends SharedFilesSyncInput {
  added: string[];
  removed: string[];
  visible: string[];
  ageMs: number;
}

export interface SharedFilesSyncResult {
  synced: boolean;
}

interface SharedFilesServiceOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const WRITE_RETRIES = 3;
const CONCURRENCY = 6;
const REMEMBERED_KEYS_PER_THREAD = 500;

function isRevisionConflict(error: unknown): boolean {
  const row = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
  } | null;
  return (
    row?.code === "thread_tabs_conflict" ||
    row?.status === 409 ||
    row?.statusCode === 409
  );
}

/**
 * Coordinates every tab add/close inside the plugin server. Client panes only
 * report key diffs; they never copy a stale tab list themselves. The per-project
 * queue is the regression fix for a close racing an already-running pull, and
 * the ledger keeps a late or stale report from undoing a newer action.
 */
export function makeSharedFilesService(
  repository: SharedFilesRepository,
  options: SharedFilesServiceOptions = {},
) {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const projectQueues = new Map<string, Promise<void>>();
  const ledgers = new Map<string, ReturnType<typeof makeFileLedger>>();
  const remembered = new Map<
    string,
    { projectId: string; keys: Map<string, string> }
  >();
  /** What this service last did to a file in a chat: the pane will report it back. */
  const echoes = new Map<string, Map<string, "open" | "closed">>();

  function ledgerFor(projectId: string) {
    let ledger = ledgers.get(projectId);
    if (!ledger) {
      ledger = makeFileLedger();
      ledgers.set(projectId, ledger);
    }
    return ledger;
  }

  function echoesFor(threadId: string) {
    let marks = echoes.get(threadId);
    if (!marks) {
      marks = new Map();
      echoes.set(threadId, marks);
    }
    return marks;
  }

  async function serialized<T>(
    projectId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = projectQueues.get(projectId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    projectQueues.set(projectId, tail);
    void tail.finally(() => {
      if (projectQueues.get(projectId) === tail) {
        projectQueues.delete(projectId);
      }
    });
    return run;
  }

  const keysOf = (projectId: string, tabs: readonly SharedFileTab[]) =>
    new Set(
      tabs.flatMap((tab) => {
        const identity = fileIdentity(tab, projectId);
        return identity ? [identityKey(identity)] : [];
      }),
    );

  function remember(
    projectId: string,
    threadId: string,
    tabs: readonly SharedFileTab[],
  ) {
    let entry = remembered.get(threadId);
    if (!entry || entry.projectId !== projectId) {
      entry = { projectId, keys: new Map() };
      remembered.set(threadId, entry);
    }
    const cache = entry.keys;
    for (const tab of tabs) {
      const identity = fileIdentity(tab, projectId);
      cache.delete(tab.id);
      if (identity) cache.set(tab.id, identityKey(identity));
    }
    while (cache.size > REMEMBERED_KEYS_PER_THREAD) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function activeRows(
    rows: readonly SharedFilesThreadRow[],
    projectId: string,
  ): SharedFilesThreadRow[] {
    return rows.filter(
      (row) => row.projectId === projectId && row.archivedAt === null,
    );
  }

  async function freshActiveRow(
    projectId: string,
    threadId: string,
  ): Promise<SharedFilesThreadRow | null> {
    const row = await repository.getThread(threadId);
    return row &&
      row.projectId === projectId &&
      row.archivedAt === null
      ? row
      : null;
  }

  async function visitRows(
    rows: readonly SharedFilesThreadRow[],
    visit: (row: SharedFilesThreadRow) => Promise<void>,
  ): Promise<number> {
    let index = 0;
    let failures = 0;
    async function worker() {
      while (index < rows.length) {
        const row = rows[index++]!;
        try {
          await visit(row);
        } catch {
          failures += 1;
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(rows.length, CONCURRENCY) }, worker),
    );
    return failures;
  }

  async function modifyTabs(
    projectId: string,
    row: SharedFilesThreadRow,
    change: (
      tabs: readonly SharedFileTab[],
      environmentId: string | null,
    ) => SharedFileTab[],
  ): Promise<SharedFilesTabSnapshot | null> {
    for (let attempt = 0; ; attempt += 1) {
      const fresh = await freshActiveRow(projectId, row.id);
      if (!fresh) return null;
      const snapshot = await repository.getTabs(row.id);
      remember(projectId, row.id, snapshot.tabs);
      const next = change(snapshot.tabs, fresh.environmentId);
      if (next === snapshot.tabs) return snapshot;
      try {
        const stillActive = await freshActiveRow(projectId, row.id);
        if (!stillActive) return null;
        const updated = await repository.updateTabs({
          threadId: row.id,
          expectedRevision: snapshot.revision,
          tabs: next,
        });
        remember(projectId, row.id, updated.tabs);
        const before = keysOf(projectId, snapshot.tabs);
        const after = keysOf(projectId, next);
        const marks = echoesFor(row.id);
        for (const key of after) if (!before.has(key)) marks.set(key, "open");
        for (const key of before) if (!after.has(key)) marks.set(key, "closed");
        return updated;
      } catch (error) {
        if (attempt >= WRITE_RETRIES - 1 || !isRevisionConflict(error)) {
          throw error;
        }
      }
    }
  }

  async function pull(
    input: SharedFilesSyncInput,
  ): Promise<SharedFilesSyncResult> {
    return serialized(input.projectId, async () => {
      const current = await freshActiveRow(input.projectId, input.threadId);
      if (!current) return { synced: false };
      const rows = activeRows(
        await repository.listThreads(input.projectId),
        input.projectId,
      );

      const incoming = new Map<string, SharedFileTab>();
      let failures = await visitRows(
        rows.filter((row) => row.id !== current.id),
        async (row) => {
          if (!(await freshActiveRow(input.projectId, row.id))) return;
          const snapshot = await repository.getTabs(row.id);
          remember(input.projectId, row.id, snapshot.tabs);
          for (const tab of snapshot.tabs) {
            if (incoming.size >= 200) break;
            const identity = fileIdentity(tab, input.projectId);
            if (!identity) continue;
            const key = identityKey(identity);
            if (ledgerFor(input.projectId).isClosed(key, now())) continue;
            if (!incoming.has(key)) incoming.set(key, tab);
          }
        },
      );

      try {
        await modifyTabs(input.projectId, current, (tabs, environmentId) =>
          mergeFileTabs(tabs, incoming.values(), input.projectId, environmentId),
        );
      } catch {
        failures += 1;
      }
      if (failures > 0) {
        throw new Error(`shared file tab synchronization failed (${failures})`);
      }
      return { synced: true };
    });
  }

  async function changed(
    input: SharedFilesChangedInput,
  ): Promise<SharedFilesSyncResult> {
    // Before queueing: waiting for other panes must not make the action newer.
    const at = now() - input.ageMs;
    return serialized(input.projectId, async () => {
      const current = await freshActiveRow(input.projectId, input.threadId);
      if (!current) return { synced: false };
      const rows = activeRows(
        await repository.listThreads(input.projectId),
        input.projectId,
      );

      const addedIds = new Set(input.added);
      let snapshot = await repository.getTabs(current.id);
      for (const delay of [80, 220, 500]) {
        const ids = new Set(snapshot.tabs.map((tab) => tab.id));
        const additionsSaved = input.added.every((id) => ids.has(id));
        const removalsSaved = input.removed.every((id) => !ids.has(id));
        if (additionsSaved && removalsSaved) break;
        await sleep(delay);
        if (!(await freshActiveRow(input.projectId, current.id))) {
          return { synced: false };
        }
        snapshot = await repository.getTabs(current.id);
      }
      if (!(await freshActiveRow(input.projectId, current.id))) {
        return { synced: false };
      }
      remember(input.projectId, current.id, snapshot.tabs);

      const ledger = ledgerFor(input.projectId);
      const marks = echoesFor(current.id);
      // A viewer switch removes one representation and opens another for the
      // same file. A file still in BB's saved revision is not closed.
      const live = keysOf(input.projectId, snapshot.tabs);
      const closedKeys = new Set<string>();
      for (const id of input.removed) {
        // Without a remembered file and revision the close stays in this chat.
        const key = remembered.get(current.id)?.keys.get(id);
        if (!key || live.has(key) || marks.get(key) === "closed") continue;
        marks.delete(key);
        if (ledger.record(key, "closed", at, current.id, now())) {
          closedKeys.add(key);
        }
      }

      const staleKeys = new Set<string>();
      const opened = snapshot.tabs.filter((tab) => {
        if (!addedIds.has(tab.id)) return false;
        const identity = fileIdentity(tab, input.projectId);
        if (!identity) return false;
        const key = identityKey(identity);
        if (marks.get(key) === "open") {
          // Our own copy, not a user action; drop it if the file closed since.
          if (ledger.isClosed(key, now())) staleKeys.add(key);
          return false;
        }
        marks.delete(key);
        if (ledger.record(key, "open", at, current.id, now())) return true;
        if (ledger.isClosed(key, now())) staleKeys.add(key);
        return false;
      });

      let failures = 0;
      if (opened.length > 0) {
        const visible = new Set(input.visible);
        failures += await visitRows(
          rows.filter((row) => row.id !== current.id && visible.has(row.id)),
          async (row) => {
            await modifyTabs(input.projectId, row, (tabs, environmentId) =>
              mergeFileTabs(tabs, opened, input.projectId, environmentId),
            );
          },
        );
      }

      if (staleKeys.size > 0) {
        failures += await visitRows([current], async (row) => {
          await modifyTabs(input.projectId, row, (tabs, environmentId) =>
            removeFileTabs(tabs, staleKeys, input.projectId, environmentId),
          );
        });
      }

      if (closedKeys.size > 0) {
        failures += await visitRows(
          rows.filter((row) => row.id !== current.id),
          async (row) => {
            await modifyTabs(input.projectId, row, (tabs, environmentId) =>
              removeFileTabs(tabs, closedKeys, input.projectId, environmentId),
            );
          },
        );
      }

      if (failures > 0) {
        throw new Error(`shared file tab synchronization failed (${failures})`);
      }
      return { synced: true };
    });
  }

  /**
   * BB keeps a tab's id when it switches to another revision, and panes cannot
   * see that. Re-reading saved tabs keeps the remembered revision current.
   */
  async function refresh(threadId: string): Promise<void> {
    const projectId = remembered.get(threadId)?.projectId;
    if (!projectId) return;
    const snapshot = await repository.getTabs(threadId);
    if (remembered.get(threadId)?.projectId === projectId) {
      remember(projectId, threadId, snapshot.tabs);
    }
  }

  return { pull, changed, refresh };
}
