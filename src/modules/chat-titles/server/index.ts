import type Database from "better-sqlite3";
import type {
  BbPluginApi,
  PluginRpcHandlers,
  PluginThreadEventPayloads,
} from "@get-bb/plugin-sdk";
import { userError } from "../../../../user-error";
import { chatTitlesRpc, chatTitlesTag } from "../contract";
import {
  mayRename,
  newTitleRecord,
  observeTitle,
  recordFailure,
  recordSuccess,
} from "../models/policy";
import { makeTitleHelper } from "./helper";
import { makeChatTitlesRepository } from "./repository";

export { chatTitlesRpc } from "../contract";
export { CHAT_TITLES_MIGRATION } from "./repository";

type Thread = PluginThreadEventPayloads["thread.created"]["thread"];
type Result = { title: string | null; changed: boolean };

export function createChatTitlesModule(
  bb: BbPluginApi,
  db: Database.Database,
) {
  const repo = makeChatTitlesRepository(db);
  const helper = makeTitleHelper(bb);
  const running = new Map<string, Promise<Result>>();
  /** Chat id -> its age when its title was last seen empty. */
  const emptyFor = new Map<string, number>();
  const changed = () => bb.rpc.experimental_invalidate([chatTitlesTag]);

  function observe(thread: Thread) {
    // Our own write is on its way; `generate` settles the record itself.
    if (running.has(thread.id)) return;
    const record = repo.get(thread.id);
    if (!record || record.manual) return;
    if (!thread.title) {
      emptyFor.set(thread.id, Date.now() - thread.createdAt);
      return;
    }
    const next = observeTitle(
      record,
      thread.title,
      emptyFor.get(thread.id) ?? 0,
    );
    emptyFor.delete(thread.id);
    if (next !== record) repo.put(next);
  }

  async function generate(threadId: string): Promise<Result> {
    const before = await bb.sdk.threads.get({ threadId });
    const { model } = repo.config();
    let title: string | null;
    if (model) {
      title = await helper.generate(before, model);
      const now = await bb.sdk.threads.get({ threadId });
      if (now.title !== before.title || now.deletedAt !== null) {
        // Renamed or deleted while the model was thinking: that wins.
        if (now.deletedAt === null) markTyped(threadId, now.title);
        return { title: now.title, changed: false };
      }
      if (title !== before.title)
        await bb.sdk.threads.update({ threadId, title });
    } else {
      try {
        const after = await bb.sdk.threads.experimental_regenerateTitle({
          threadId,
        });
        title = after.title;
      } catch (error) {
        throw userError("title_service_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (title)
      repo.put(
        recordSuccess(
          repo.get(threadId) ?? newTitleRecord(threadId),
          title,
          before.title,
        ),
      );
    changed();
    return { title, changed: title !== before.title };
  }

  /** One request at a time per chat; a second one joins the first. */
  function generateOnce(threadId: string): Promise<Result> {
    const current = running.get(threadId);
    if (current) return current;
    const run = generate(threadId).finally(() => running.delete(threadId));
    running.set(threadId, run);
    return run;
  }

  async function autoName(threadId: string) {
    if (!repo.get(threadId) || running.has(threadId)) return;
    const thread = await bb.sdk.threads.get({ threadId });
    observe(thread);
    const record = repo.get(threadId);
    if (
      !record ||
      running.has(threadId) ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !mayRename(record, Date.now())
    )
      return;
    try {
      await generateOnce(threadId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = repo.get(threadId);
      if (!latest) return;
      const failed = recordFailure(latest, message, Date.now());
      repo.put(failed);
      changed();
      bb.log.warn(
        `chat title for ${threadId} failed (attempt ${failed.attempts}): ${message}`,
      );
    }
  }

  function markTyped(threadId: string, title: string | null) {
    const record =
      repo.get(threadId) ??
      (repo.config().enabled ? newTitleRecord(threadId) : null);
    if (!record) return;
    repo.put({
      ...record,
      observed: title,
      manual: true,
      attempts: 0,
      lastError: null,
    });
    changed();
  }

  bb.events.on("thread.created", ({ thread }) => {
    if (
      helper.isHelper(thread) ||
      !repo.config().enabled ||
      thread.visibility === "hidden" ||
      thread.parentThreadId !== null
    )
      return;
    // A chat that starts with a title was named by whoever created it.
    repo.put({
      ...newTitleRecord(thread.id),
      observed: thread.title,
      manual: !!thread.title,
    });
  });
  bb.events.on("experimental_thread.events", ({ thread }) => observe(thread));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (!repo.config().enabled || !lastAssistantText) return;
    void autoName(thread.id).catch((error: unknown) =>
      bb.log.warn(`chat title for ${thread.id} skipped: ${String(error)}`),
    );
  });
  bb.events.on("thread.failed", ({ thread, error }) =>
    helper.noteFailure(thread.id, error),
  );
  bb.events.on("thread.deleted", ({ thread }) => {
    emptyFor.delete(thread.id);
    if (repo.remove(thread.id)) changed();
  });
  bb.onDispose(() => helper.dispose());

  const handlers: PluginRpcHandlers<typeof chatTitlesRpc> = {
    chat_titles_get: () => ({
      config: repo.config(),
      undo: repo.undo(),
      failures: repo.failures(),
    }),
    chat_titles_save: (config) => {
      const modelChanged =
        JSON.stringify(repo.config().model) !== JSON.stringify(config.model);
      repo.saveConfig(config);
      if (modelChanged) repo.resetFailures();
      changed();
      return config;
    },
    chat_title_generate: ({ threadId }) => generateOnce(threadId),
    chat_title_restore: async ({ threadId }) => {
      const record = repo.get(threadId);
      const thread = await bb.sdk.threads.get({ threadId });
      if (!record?.written || thread.title !== record.written)
        throw userError("title_restore_changed");
      await bb.sdk.threads.update({ threadId, title: record.previous });
      // Going back is the user's choice: automatic naming stays away.
      repo.put({
        ...record,
        observed: record.previous,
        manual: true,
        written: null,
        previous: null,
      });
      changed();
      return { title: record.previous };
    },
    chat_title_typed: ({ threadId, title }) => {
      markTyped(threadId, title);
      return { ok: true };
    },
  };

  return {
    handlers,
    isHelper: helper.isHelper,
    isHelperId: helper.isHelperId,
  };
}
