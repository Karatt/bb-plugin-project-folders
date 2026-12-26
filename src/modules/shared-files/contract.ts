import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const projectThread = {
  projectId: z.string().min(1),
  threadId: z.string().min(1),
};
const tabKey = z.string().min(1).max(4_194_304);
const syncOutput = z.object({ synced: z.boolean() });

/** Shared app/server contract. Payloads stay inside the plugin server; panes report only tab-key diffs. */
export const sharedFilesRpc = defineRpcContract({
  project_file_tabs_pull: {
    input: z.object(projectThread),
    output: syncOutput,
  },
  project_file_tabs_changed: {
    input: z.object({
      ...projectThread,
      added: z.array(tabKey).max(200),
      removed: z.array(tabKey).max(200),
      visible: z.array(z.string().min(1)).max(200),
      /** Time since the pane saw the change; lets the server order panes without comparing clocks. */
      ageMs: z.number().int().min(0).max(86_400_000),
    }),
    output: syncOutput,
  },
});
