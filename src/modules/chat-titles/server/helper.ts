import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { userError } from "../../../../user-error";
import type { TitleModel } from "../models/config";
import { buildTitlePrompt, buildTranscript, cleanTitle } from "../models/prompt";

const HELPER_TITLE = "Chat title helper";
const POLL_MS = 1_000;
const TIMEOUT_MS = 90_000;

type HelperThread = {
  id: string;
  title: string | null;
  visibility: string;
  originPluginId: string | null;
};
type Target = {
  id: string;
  environmentId: string | null;
  archivedAt: number | null;
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Asks a chosen model for a title through a short hidden chat. */
export function makeTitleHelper(bb: BbPluginApi) {
  const ids = new Set<string>();
  const errors = new Map<string, string>();
  let disposed = false;
  // A title needs no tools. One that asks for permission has gone astray.
  bb.events.on("interaction.pending", ({ thread }) => {
    if (ids.has(thread.id))
      errors.set(thread.id, "the model tried to use a tool");
  });
  const sleep = () => new Promise((resolve) => setTimeout(resolve, POLL_MS));

  async function checkModel(target: Target, pin: TitleModel) {
    let catalog;
    try {
      const { providerId } = pin;
      const { environmentId } = target;
      catalog = await bb.sdk.providers.models(
        environmentId ? { providerId, environmentId } : { providerId },
      );
    } catch (error) {
      throw userError("title_provider_failed", {
        provider: pin.providerId,
        detail: messageOf(error),
      });
    }
    // An empty catalog says nothing about the model; let the provider decide.
    if (
      catalog.models.length > 0 &&
      !catalog.models.some((m) => m.id === pin.model || m.model === pin.model)
    )
      throw userError("title_model_unavailable", {
        provider: pin.providerId,
        model: pin.model,
      });
  }

  /**
   * BB has no tool-free mode, and the prompt quotes a conversation that may
   * talk the model into using one. So the helper never sees the repository: it
   * gets an empty folder of its own, the only place `accept-edits` lets it write.
   */
  async function emptyFolder(target: Target) {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const personal = projects.find((p) => p.kind === "personal");
    if (!personal) throw new Error("BB has no personal folder");
    const hostId = target.environmentId
      ? (
          await bb.sdk.environments.get({
            environmentId: target.environmentId,
          })
        ).hostId
      : null;
    return {
      projectId: personal.id,
      environment: {
        type: "host" as const,
        ...(hostId ? { hostId } : {}),
        workspace: { type: "personal" as const },
      },
    };
  }

  async function answer(helperId: string, providerId: string) {
    const deadline = Date.now() + TIMEOUT_MS;
    while (!disposed && Date.now() < deadline) {
      const refusal = errors.get(helperId);
      if (refusal)
        throw userError("title_provider_failed", {
          provider: providerId,
          detail: refusal,
        });
      const { status, deletedAt } = await bb.sdk.threads.get({
        threadId: helperId,
      });
      if (status === "idle") {
        const { output } = await bb.sdk.threads.output({ threadId: helperId });
        const title = cleanTitle(output ?? "");
        if (!title) throw userError("title_empty", { provider: providerId });
        return title;
      }
      if (status === "error" || deletedAt !== null) {
        // The event with the reason can land just after the status.
        if (!errors.has(helperId)) await sleep();
        throw userError("title_provider_failed", {
          provider: providerId,
          detail: errors.get(helperId) ?? status,
        });
      }
      await sleep();
    }
    throw userError("title_timeout", {
      provider: providerId,
      seconds: String(TIMEOUT_MS / 1000),
    });
  }

  return {
    /** Also remembers the id, so the chat is recognized after it is deleted. */
    isHelper(thread: HelperThread): boolean {
      if (
        thread.visibility !== "hidden" ||
        thread.originPluginId !== bb.pluginId ||
        thread.title !== HELPER_TITLE
      )
        return ids.has(thread.id);
      ids.add(thread.id);
      return true;
    },
    isHelperId: (threadId: string) => ids.has(threadId),
    noteFailure(threadId: string, error: string | null) {
      if (error && ids.has(threadId)) errors.set(threadId, error);
    },
    dispose() {
      disposed = true;
    },
    async generate(target: Target, pin: TitleModel): Promise<string> {
      const { items } = await bb.sdk.threads.conversationOutline({
        threadId: target.id,
      });
      const transcript = buildTranscript(items);
      if (!transcript) throw userError("title_no_messages");
      await checkModel(target, pin);
      let helperId: string;
      try {
        const helper = await bb.sdk.threads.spawn({
          ...(await emptyFolder(target)),
          prompt: buildTitlePrompt(transcript),
          title: HELPER_TITLE,
          providerId: pin.providerId,
          model: pin.model,
          ...(pin.reasoningLevel ? { reasoningLevel: pin.reasoningLevel } : {}),
          ...(pin.serviceTier ? { serviceTier: pin.serviceTier } : {}),
          permissionMode: "accept-edits",
          visibility: "hidden",
          // BB removes a stray helper with its chat; the owner must be live.
          ...(target.archivedAt === null
            ? { lifecycleOwnerThreadId: target.id }
            : {}),
        });
        helperId = helper.id;
      } catch (error) {
        throw userError("title_provider_failed", {
          provider: pin.providerId,
          detail: messageOf(error),
        });
      }
      ids.add(helperId);
      try {
        return await answer(helperId, pin.providerId);
      } finally {
        errors.delete(helperId);
        await bb.sdk.threads.stop({ threadId: helperId }).catch(() => {});
        await bb.sdk.threads
          .delete({ threadId: helperId, childThreadsConfirmed: true })
          .catch((error: unknown) =>
            bb.log.warn(
              `could not delete title helper ${helperId}: ${messageOf(error)}`,
            ),
          );
      }
    },
  };
}
