import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from "@google/genai";

import { inngest } from "@/inngest/client";
import { Id } from "../../../../convex/_generated/dataModel";
import { NonRetriableError } from "inngest";
import { convex } from "@/lib/convex-client";
import { api } from "../../../../convex/_generated/api";
import {
  CODING_AGENT_SYSTEM_PROMPT,
  TITLE_GENERATOR_SYSTEM_PROMPT,
} from "./constants";
import { DEFAULT_CONVERSATION_TITLE } from "../constants";
import { createReadFilesTool } from "./tools/read-files";
import { createListFilesTool } from "./tools/list-files";
import { createUpdateFileTool } from "./tools/update-file";
import { createCreateFilesTool } from "./tools/create-files";
import { createCreateFolderTool } from "./tools/create-folder";
import { createRenameFileTool } from "./tools/rename-file";
import { createDeleteFilesTool } from "./tools/delete-files";
import { createScrapeUrlsTool } from "./tools/scrape-urls";

interface MessageEvent {
  messageId: Id<"messages">;
  conversationId: Id<"conversations">;
  projectId: Id<"projects">;
  message: string;
}

const GEMINI_MODEL = "gemini-4-hydrogen";

const FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "listFiles",
    description:
      "List all files and folders in the project. Returns names, IDs, types, and parentId for each item. Items with parentId: null are at root level. Use the parentId to understand the folder structure - items with the same parentId are in the same folder.",
  },
  {
    name: "readFiles",
    description: "Read the content of files from the project. Returns file contents.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fileIds: {
          type: Type.ARRAY,
          description: "Array of file IDs to read",
          items: { type: Type.STRING },
        },
      },
      required: ["fileIds"],
    },
  },
  {
    name: "updateFile",
    description: "Update the content of an existing file",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fileId: {
          type: Type.STRING,
          description: "The ID of the file to update",
        },
        content: {
          type: Type.STRING,
          description: "The new content for the file",
        },
      },
      required: ["fileId", "content"],
    },
  },
  {
    name: "createFiles",
    description:
      "Create multiple files at once in the same folder. Use this to batch create files that share the same parent folder. More efficient than creating files one by one.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        parentId: {
          type: Type.STRING,
          description:
            "The ID of the parent folder. Use empty string for root level. Must be a valid folder ID from listFiles.",
        },
        files: {
          type: Type.ARRAY,
          description: "Array of files to create",
          items: {
            type: Type.OBJECT,
            properties: {
              name: {
                type: Type.STRING,
                description: "The file name including extension",
              },
              content: {
                type: Type.STRING,
                description: "The file content",
              },
            },
            required: ["name", "content"],
          },
        },
      },
      required: ["parentId", "files"],
    },
  },
  {
    name: "createFolder",
    description: "Create a new folder in the project",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: {
          type: Type.STRING,
          description: "The name of the folder to create",
        },
        parentId: {
          type: Type.STRING,
          description:
            "The ID (not name!) of the parent folder from listFiles, or empty string for root level",
        },
      },
      required: ["name", "parentId"],
    },
  },
  {
    name: "renameFile",
    description: "Rename a file or folder",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fileId: {
          type: Type.STRING,
          description: "The ID of the file or folder to rename",
        },
        newName: {
          type: Type.STRING,
          description: "The new name for the file or folder",
        },
      },
      required: ["fileId", "newName"],
    },
  },
  {
    name: "deleteFiles",
    description:
      "Delete files or folders from the project. If deleting a folder, all contents will be deleted recursively.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fileIds: {
          type: Type.ARRAY,
          description: "Array of file or folder IDs to delete",
          items: { type: Type.STRING },
        },
      },
      required: ["fileIds"],
    },
  },
  {
    name: "scrapeUrls",
    description:
      "Scrape content from URLs to get documentation or reference material. Use this when the user provides URLs or references external documentation. Returns markdown content from the scraped pages.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        urls: {
          type: Type.ARRAY,
          description: "Array of URLs to scrape for content",
          items: { type: Type.STRING },
        },
      },
      required: ["urls"],
    },
  },
];

function normalizeToolArgs(
  toolName: string,
  rawArgs: Record<string, unknown>
): Record<string, unknown> {
  if (toolName === "createFiles" || toolName === "createFolder") {
    return {
      ...rawArgs,
      parentId:
        typeof rawArgs.parentId === "string" ? rawArgs.parentId : "",
    };
  }
  return rawArgs;
}

type AgentToolLike = {
  handler?: (
    args: Record<string, unknown>,
    ctx: { step: unknown }
  ) => Promise<unknown>;
};

async function invokeTool(
  tool: unknown,
  args: Record<string, unknown>,
  step: unknown
): Promise<unknown> {
  const t = tool as AgentToolLike | undefined;
  if (!t || typeof t.handler !== "function") {
    return "Error: Tool handler not found";
  }
  return await t.handler(args, { step });
}

export const processMessage = inngest.createFunction(
  {
    id: "process-message",
    cancelOn: [
      {
        event: "message/cancel",
        if: "event.data.messageId == async.data.messageId",
      },
    ],
    onFailure: async ({ event, step }) => {
      const { messageId } = event.data.event.data as MessageEvent;
      const internalKey = process.env.POLARIS_CONVEX_INTERNAL_KEY;

      if (internalKey) {
        await step.run("update-message-on-failure", async () => {
          await convex.mutation(api.system.updateMessageContent, {
            internalKey,
            messageId,
            content:
              "My apologies, I encountered an error while processing your request. Let me know if you need anything else!",
          });
        });
      }
    },
  },
  {
    event: "message/sent",
  },
  async ({ event, step }) => {
    const { messageId, conversationId, projectId, message } =
      event.data as MessageEvent;

    const internalKey = process.env.POLARIS_CONVEX_INTERNAL_KEY;
    if (!internalKey) {
      throw new NonRetriableError("POLARIS_CONVEX_INTERNAL_KEY is not configured");
    }

    const geminiApiKey =
      process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY;
    if (!geminiApiKey) {
      throw new NonRetriableError(
        "GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY is not configured"
      );
    }

    const ai = new GoogleGenAI({ apiKey: geminiApiKey });

    // TODO: Check if this is needed
    await step.sleep("wait-for-db-sync", "1s");

    const conversation = await step.run("get-conversation", async () => {
      return await convex.query(api.system.getConversationById, {
        internalKey,
        conversationId,
      });
    });

    if (!conversation) {
      throw new NonRetriableError("Conversation not found");
    }

    const recentMessages = await step.run("get-recent-messages", async () => {
      return await convex.query(api.system.getRecentMessages, {
        internalKey,
        conversationId,
        limit: 10,
      });
    });

    let systemPrompt = CODING_AGENT_SYSTEM_PROMPT;

    const contextMessages = recentMessages.filter(
      (msg) => msg._id !== messageId && msg.content.trim() !== ""
    );

    if (contextMessages.length > 0) {
      const historyText = contextMessages
        .map((msg) => `${msg.role.toUpperCase()}: ${msg.content}`)
        .join("\n\n");

      systemPrompt += `\n\n## Previous Conversation (for context only - do NOT repeat these responses):\n${historyText}\n\n## Current Request:\nRespond ONLY to the user's new message below. Do not repeat or reference your previous responses.`;
    }

    const shouldGenerateTitle =
      conversation.title === DEFAULT_CONVERSATION_TITLE;

    if (shouldGenerateTitle) {
      const generatedTitle = await step.run("generate-title", async () => {
        const res = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: message,
          config: {
            systemInstruction: TITLE_GENERATOR_SYSTEM_PROMPT,
            temperature: 0,
            maxOutputTokens: 50,
          },
        });
        return res.text?.trim() ?? "";
      });

      if (generatedTitle) {
        await step.run("update-conversation-title", async () => {
          await convex.mutation(api.system.updateConversationTitle, {
            internalKey,
            conversationId,
            title: generatedTitle,
          });
        });
      }
    }

    const toolMap: Record<string, unknown> = {
      listFiles: createListFilesTool({ internalKey, projectId }),
      readFiles: createReadFilesTool({ internalKey }),
      updateFile: createUpdateFileTool({ internalKey }),
      createFiles: createCreateFilesTool({ projectId, internalKey }),
      createFolder: createCreateFolderTool({ projectId, internalKey }),
      renameFile: createRenameFileTool({ internalKey }),
      deleteFiles: createDeleteFilesTool({ internalKey }),
      scrapeUrls: createScrapeUrlsTool(),
    };

    const contents: Content[] = [{ role: "user", parts: [{ text: message }] }];
    let assistantResponse =
      "I processed your request. Let me know if you need anything else!";

    const maxIter = 20;
    for (let iter = 0; iter < maxIter; iter++) {
      const modelContent = await step.run(`gemini-turn-${iter}`, async () => {
        const res = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents,
          config: {
            systemInstruction: systemPrompt,
            temperature: 0.3,
            maxOutputTokens: 16000,
            tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
          },
        });

        const content = res.candidates?.[0]?.content;
        if (!content?.parts?.length) {
          throw new Error("Gemini returned empty content parts");
        }
        return content;
      });

      // Keep the raw model Content object (including thoughtSignature) intact across turns
      contents.push(modelContent);

      const parts = modelContent.parts ?? [];
      const functionCallParts = parts.filter((p) => Boolean(p.functionCall));

      if (functionCallParts.length === 0) {
        const text = parts
          .map((p) => ("text" in p && typeof p.text === "string" ? p.text : ""))
          .join("")
          .trim();

        if (text) {
          assistantResponse = text;
        }
        break;
      }

      const responseParts: Part[] = [];
      for (let i = 0; i < functionCallParts.length; i++) {
        const fc = functionCallParts[i].functionCall!;
        const toolName = fc.name ?? "unknown";
        const toolArgs = normalizeToolArgs(
          toolName,
          (fc.args ?? {}) as Record<string, unknown>
        );

        // Tools already call toolStep?.run(...) internally, so invoke directly without an outer step.run
        const toolResult = await invokeTool(toolMap[toolName], toolArgs, step);

        responseParts.push({
          functionResponse: {
            ...(fc.id ? { id: fc.id } : {}),
            name: toolName,
            response: { output: toolResult },
          },
        });
      }

      contents.push({ role: "user", parts: responseParts });
    }

    await step.run("update-assistant-message", async () => {
      await convex.mutation(api.system.updateMessageContent, {
        internalKey,
        messageId,
        content: assistantResponse,
      });
    });

    return { success: true, messageId, conversationId };
  }
);