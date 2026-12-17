import { MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ChatMessage } from "../../types";
import {
  applyOptimisticUserMessagesAction,
  dropOptimisticHandoff,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
} from "./optimisticUserMessages";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function message(id: string, ...previewUrls: string[]): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...(previewUrls.length > 0
      ? {
          attachments: previewUrls.map((previewUrl, index) => ({
            type: "image",
            id: `${id}-image-${index}`,
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl,
          })),
        }
      : {}),
  } as ChatMessage;
}

const ids = (...values: string[]) => new Set(values.map((value) => MessageId.make(value)));

describe("optimistic user messages", () => {
  it("matches only this device's echo and preserves a second send with identical text", () => {
    const state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("m1", "blob:one"),
      { ...message("m2"), text: "m1" },
    ]);
    const echoes = ids("device-resource:other:m2", "device-resource:mine:m1");
    expect(reconcileOptimisticUserMessages(state, threadA, echoes)).toBe(state);
    const next = reconcileOptimisticUserMessages(state, threadA, echoes, "mine");
    expect(next.messages.map((item) => item.id)).toEqual(["m2"]);
    expect(next.handoff).toEqual({ "device-resource:mine:m1": ["blob:one"] });
    expect(reconcileOptimisticUserMessages(next, threadA, ids("m2"), "mine").messages).toEqual([]);
  });

  it("an acknowledged message stays gone after the server drops its row", () => {
    let state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("m1"),
      message("m2", "blob:two"),
      // A draft image restored after a reload previews from a data URL, not a blob.
      message("m3", "data:image/png;base64,AA==", "blob:three"),
    ]);
    state = reconcileOptimisticUserMessages(state, threadA, ids("m1", "m2", "m3"));
    expect(state.messages).toEqual([]);
    expect(state.handoff).toEqual({ m2: ["blob:two"], m3: [null, "blob:three"] });

    // A cancelled queued run or a rewind removes the server's copy again.
    state = reconcileOptimisticUserMessages(state, threadA, ids());
    expect(state.messages).toEqual([]);

    state = dropOptimisticHandoff(state, threadA, MessageId.make("m2"));
    state = dropOptimisticHandoff(state, threadA, MessageId.make("m3"));
    expect(state.handoff).toEqual({});
  });

  it("releases the previous thread's messages when the thread changes", () => {
    let state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("a1"),
    ]);
    state = reconcileOptimisticUserMessages(state, threadB, ids());
    state = reconcileOptimisticUserMessages(state, threadA, ids());
    expect(state).toEqual(emptyOptimisticUserMessages(threadA));
  });

  it("drops a late update for a thread the view has left", () => {
    const state = reconcileOptimisticUserMessages(
      applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
        message("a1"),
      ]),
      threadB,
      ids(),
    );
    expect(applyOptimisticUserMessagesAction(state, threadA, [message("a2")])).toBe(state);
  });
});
