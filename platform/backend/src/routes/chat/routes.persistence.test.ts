import { eq } from "drizzle-orm";

import db, { schema } from "@/database";
import ConversationModel from "@/models/conversation";
import MessageModel from "@/models/message";
import { describe, expect, test } from "@/test";

import { __test } from "./routes";

const { persistNewMessages } = __test;

/**
 * Integration tests for persistNewMessages on the approval-resolution path.
 *
 * The unit tests in routes.test.ts cover hasResolvedApprovalState and
 * getMessageParts in isolation. They prove the helpers work but don't prove
 * the wiring inside persistNewMessages does what we expect — if the call
 * site were wrong (e.g. invoked AFTER getMessagesNotYetPersisted, or gated
 * on the wrong context), every helper test would still pass and the bug
 * would still ship.
 *
 * These tests exercise the whole onFinish persistence path against a real
 * PGlite database and verify the DB row actually transitions out of
 * approval-requested state.
 */
describe("persistNewMessages — approval resolution (#4030)", () => {
  test("updates the existing assistant message when a tool-call resolves to output-available", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const agent = await makeAgent({
      name: "Approval Resolution Agent",
      teams: [],
    });

    const conversation = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
      title: "Approval resolution onFinish",
      selectedModel: "claude-3-haiku-20240307",
    });

    const sdkMessageId = "assistant-content-1";
    const initialAssistant = {
      id: sdkMessageId,
      role: "assistant",
      parts: [
        {
          type: "tool-archestra__some_tool",
          toolCallId: "call-1",
          state: "approval-requested",
        },
      ],
    };

    const created = await MessageModel.create({
      conversationId: conversation.id,
      role: "assistant",
      content: initialAssistant,
    });

    // The incoming uiMessages mirror what AI SDK's onFinish hands the
    // backend after the user approved and the tool executed: same SDK
    // content id, same toolCallId, state mutated in place.
    const resolvedAssistant = {
      id: sdkMessageId,
      role: "assistant",
      parts: [
        {
          type: "tool-archestra__some_tool",
          toolCallId: "call-1",
          state: "output-available",
          output: { result: "ok" },
        },
      ],
    };

    const persistedCount = await persistNewMessages(
      conversation.id,
      [resolvedAssistant],
      "onFinish",
    );

    // No NEW messages — only the in-place update — so the insert path
    // returns 0.
    expect(persistedCount).toBe(0);

    // The DB row's content should now reflect the resolved state.
    const reloaded = await MessageModel.findById(created.id);
    expect(reloaded).not.toBeNull();
    const reloadedContent = reloaded?.content as {
      parts?: Array<{ state?: string; output?: unknown }>;
    };
    expect(reloadedContent.parts?.[0]?.state).toBe("output-available");
    expect(reloadedContent.parts?.[0]?.output).toEqual({ result: "ok" });

    // Exactly one row in the conversation — no duplicate insert.
    const rows = await MessageModel.findByConversation(conversation.id);
    expect(rows).toHaveLength(1);
  });

  test("does not run on non-onFinish contexts (gate)", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const agent = await makeAgent({ name: "Gate Agent", teams: [] });

    const conversation = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
      title: "Gate test",
      selectedModel: "claude-3-haiku-20240307",
    });

    const sdkMessageId = "assistant-content-2";
    const created = await MessageModel.create({
      conversationId: conversation.id,
      role: "assistant",
      content: {
        id: sdkMessageId,
        role: "assistant",
        parts: [
          {
            type: "tool-archestra__some_tool",
            toolCallId: "call-2",
            state: "approval-requested",
          },
        ],
      },
    });

    // Same resolved payload, but context is onError. The gate should
    // suppress the in-place update; the DB row stays in approval-requested.
    await persistNewMessages(
      conversation.id,
      [
        {
          id: sdkMessageId,
          role: "assistant",
          parts: [
            {
              type: "tool-archestra__some_tool",
              toolCallId: "call-2",
              state: "output-available",
              output: { result: "ok" },
            },
          ],
        },
      ],
      "onError",
    );

    const reloaded = await MessageModel.findById(created.id);
    const reloadedContent = reloaded?.content as {
      parts?: Array<{ state?: string }>;
    };
    expect(reloadedContent.parts?.[0]?.state).toBe("approval-requested");
  });

  test("inserts new messages alongside in-place updates in the same call", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const agent = await makeAgent({
      name: "Update + Insert Agent",
      teams: [],
    });

    const conversation = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
      title: "Update + insert mix",
      selectedModel: "claude-3-haiku-20240307",
    });

    const sdkMessageId = "assistant-content-3";
    const created = await MessageModel.create({
      conversationId: conversation.id,
      role: "assistant",
      content: {
        id: sdkMessageId,
        role: "assistant",
        parts: [
          {
            type: "tool-archestra__some_tool",
            toolCallId: "call-3",
            state: "approval-requested",
          },
        ],
      },
    });

    await persistNewMessages(
      conversation.id,
      [
        // The original assistant message, now resolved.
        {
          id: sdkMessageId,
          role: "assistant",
          parts: [
            {
              type: "tool-archestra__some_tool",
              toolCallId: "call-3",
              state: "output-available",
              output: { result: "ok" },
            },
          ],
        },
        // The follow-up assistant turn that runs after the tool resolved.
        {
          id: "assistant-content-4",
          role: "assistant",
          parts: [{ type: "text", text: "Done." }],
        },
      ],
      "onFinish",
    );

    const rows = await MessageModel.findByConversation(conversation.id);
    expect(rows).toHaveLength(2);

    const updatedRow = rows.find((row) => row.id === created.id);
    expect(updatedRow).toBeDefined();
    const updatedContent = updatedRow?.content as {
      parts?: Array<{ state?: string }>;
    };
    expect(updatedContent.parts?.[0]?.state).toBe("output-available");

    const insertedRow = rows.find((row) => row.id !== created.id);
    expect(insertedRow).toBeDefined();
    const insertedContent = insertedRow?.content as {
      parts?: Array<{ text?: string }>;
    };
    expect(insertedContent.parts?.[0]?.text).toBe("Done.");
  });

  test("matches existing messages by AI SDK content id when DB UUIDs differ", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const agent = await makeAgent({
      name: "Content ID Match Agent",
      teams: [],
    });

    const conversation = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
      title: "Content id matching",
      selectedModel: "claude-3-haiku-20240307",
    });

    // The DB row carries a UUID, but the content's SDK id is a nanoid;
    // useChat threads can still send the nanoid form on follow-ups.
    const sdkMessageId = "temp-assistant-nanoid";
    const created = await MessageModel.create({
      conversationId: conversation.id,
      role: "assistant",
      content: {
        id: sdkMessageId,
        role: "assistant",
        parts: [
          {
            type: "tool-archestra__some_tool",
            toolCallId: "call-4",
            state: "approval-requested",
          },
        ],
      },
    });

    await persistNewMessages(
      conversation.id,
      [
        {
          id: sdkMessageId, // SDK id, not the DB UUID
          role: "assistant",
          parts: [
            {
              type: "tool-archestra__some_tool",
              toolCallId: "call-4",
              state: "output-denied",
            },
          ],
        },
      ],
      "onFinish",
    );

    const reloaded = await MessageModel.findById(created.id);
    const reloadedContent = reloaded?.content as {
      parts?: Array<{ state?: string }>;
    };
    expect(reloadedContent.parts?.[0]?.state).toBe("output-denied");
  });

  test("is a no-op when the message is already resolved (idempotent)", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const agent = await makeAgent({
      name: "Idempotency Agent",
      teams: [],
    });

    const conversation = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
      title: "Idempotency",
      selectedModel: "claude-3-haiku-20240307",
    });

    const sdkMessageId = "assistant-content-5";
    const initialContent = {
      id: sdkMessageId,
      role: "assistant",
      parts: [
        {
          type: "tool-archestra__some_tool",
          toolCallId: "call-5",
          state: "output-available",
          output: { result: "already done" },
        },
      ],
    };

    const created = await MessageModel.create({
      conversationId: conversation.id,
      role: "assistant",
      content: initialContent,
    });

    const [conversationBefore] = await db
      .select()
      .from(schema.conversationsTable)
      .where(eq(schema.conversationsTable.id, conversation.id));

    // Run with the same already-resolved payload. The DB part is no longer
    // approval-requested, so the heuristic returns false and updateContent
    // is never called — conversation updatedAt should NOT bump.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await persistNewMessages(conversation.id, [initialContent], "onFinish");

    const [conversationAfter] = await db
      .select()
      .from(schema.conversationsTable)
      .where(eq(schema.conversationsTable.id, conversation.id));

    expect(conversationAfter.updatedAt.getTime()).toBe(
      conversationBefore.updatedAt.getTime(),
    );

    const reloaded = await MessageModel.findById(created.id);
    expect(reloaded?.content).toEqual(initialContent);
  });
});
