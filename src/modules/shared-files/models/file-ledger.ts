/** How long a close outranks tabs still saved in other chats. */
const TTL_MS = 10 * 60_000;

type FileState = "open" | "closed";

interface Entry {
  state: FileState;
  at: number;
  threadId: string;
}

/**
 * The last user action per file in one project. Panes report changes late and
 * out of order, so an action older than the recorded one is stale.
 */
export function makeFileLedger() {
  const entries = new Map<string, Entry>();

  function current(key: string, now: number): Entry | undefined {
    const entry = entries.get(key);
    if (entry && now - entry.at > TTL_MS) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  }

  return {
    /** Records the action, or returns false when a newer one from another chat won. */
    record(
      key: string,
      state: FileState,
      at: number,
      threadId: string,
      now: number,
    ): boolean {
      for (const known of Array.from(entries.keys())) current(known, now);
      const last = entries.get(key);
      // One chat reports in order; its network delay must not reorder it.
      if (last && last.threadId !== threadId && last.at > at) return false;
      entries.set(key, { state, at, threadId });
      return true;
    },
    isClosed: (key: string, now: number) =>
      current(key, now)?.state === "closed",
  };
}
