import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

import { CLAUDE_CODE_API, CLAUDE_CODE_PROVIDER } from "./constants.ts";
import { toolNameToMcp } from "./tool-bridge.ts";

export type ClaudeContentBlock = (
	| { type: "text"; text: string }
	| { type: "image"; source: { type: "base64"; media_type: string; data: string } }
) & { cache_control?: { type: "ephemeral"; ttl: "1h" } }; // Fork: cache_control

export type ClaudeInput = {
	systemPrompt: string;
	tools: Tool[];
	userContent: ClaudeContentBlock[];
};

type ReplayPart = string | ImageContent;

function toImageBlock(image: ImageContent): ClaudeContentBlock {
	return { type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } };
}

function getLabelledParts(label: string, content: string | (TextContent | ImageContent)[]): ReplayPart[] {
	if (typeof content === "string") return [`${label}\n${content}`];

	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = content.filter((block) => block.type === "image");

	return [text ? `${label}\n${text}` : label, ...images];
}

type ReplayToolName = { messageIndex: number; raw: string; mcp: string };

function getReplayToolNames(conversation: Message[], tools: Tool[]): Map<string, ReplayToolName> {
	const exposed = new Map(tools.map((tool) => [tool.name, toolNameToMcp(tool.name)]));
	const originalNames = new Set<string>();
	const seenCallIds = new Set<string>();
	const names = new Map<string, ReplayToolName>();

	for (const [messageIndex, message] of conversation.entries()) {
		if (message.role === "toolResult") originalNames.add(message.toolName);
		if (message.role !== "assistant") continue;
		const fromClaude = message.api === CLAUDE_CODE_API && message.provider === CLAUDE_CODE_PROVIDER;
		for (const call of message.content) {
			if (call.type !== "toolCall") continue;
			originalNames.add(call.name);
			if (typeof call.id !== "string" || !call.id.trim()) continue;
			if (seenCallIds.has(call.id)) {
				names.delete(call.id);
				continue;
			}
			seenCallIds.add(call.id);
			if (!fromClaude || call.name.startsWith("mcp__")) continue;
			const mcp = exposed.get(call.name);
			if (mcp) names.set(call.id, { messageIndex, raw: call.name, mcp });
		}
	}

	// Do not make a rewritten label indistinguishable from an existing literal name.
	for (const [id, name] of names) if (originalNames.has(name.mcp)) names.delete(id);
	return names;
}

function getReplayParts(message: Message, messageIndex: number, names: ReadonlyMap<string, ReplayToolName>): ReplayPart[] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return getLabelledParts("[user]", message.content);

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") {
					const name = names.get(block.id)?.mcp ?? block.name;
					return [`[tool call ${name}] ${JSON.stringify(block.arguments)}`];
				}
				return [];
			});

		case "toolResult": {
			const call = names.get(message.toolCallId);
			const toolName = call && call.messageIndex < messageIndex && call.raw === message.toolName ? call.mcp : message.toolName;
			const label = message.isError ? `[tool result ${toolName} error]` : `[tool result ${toolName}]`;
			return getLabelledParts(label, message.content);
		}
	}
}

function toContentBlocks(parts: ReplayPart[]): ClaudeContentBlock[] {
	const blocks: ClaudeContentBlock[] = [];
	let pendingText: string[] = [];

	const flushText = () => {
		if (pendingText.length > 0) blocks.push({ type: "text", text: pendingText.join("\n\n") });
		pendingText = [];
	};

	for (const part of parts) {
		if (typeof part === "string") {
			pendingText.push(part);
		} else {
			flushText();
			blocks.push(toImageBlock(part));
		}
	}

	flushText();

	return blocks;
}

function toUnlabelledBlocks(content: string | (TextContent | ImageContent)[]): ClaudeContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];

	return content.map((block) => (block.type === "text" ? { type: "text", text: block.text } : toImageBlock(block)));
}

// Fork: the re-sent history is cut every HISTORY_CHUNK messages, counted from the start of the
// conversation, so a chunk's blocks never change once it is full. A cache entry only matches on a
// whole-block boundary: one merged block (upstream) grows every turn and never matches again.
// Not cut per user message: in a lesson the learner's answers are tool results, so everything
// after the first message would be one growing run. 8 keeps a long gap between two fresh
// processes inside the API's 20-block lookback (about 160 messages).
export const HISTORY_CHUNK = 8;

function toHistoryBlocks(history: Message[], names: ReadonlyMap<string, ReplayToolName>): ClaudeContentBlock[] {
	const chunks: ClaudeContentBlock[][] = [];
	let lastFull = -1;

	for (let start = 0; start < history.length; start += HISTORY_CHUNK) {
		const messages = history.slice(start, start + HISTORY_CHUNK);
		const blocks = toContentBlocks(messages.flatMap((message, index) => getReplayParts(message, start + index, names)));
		if (blocks.length === 0) continue;
		if (messages.length === HISTORY_CHUNK) lastFull = chunks.length;
		chunks.push(blocks);
	}

	// The breakpoint goes after the last FULL chunk: the open chunk's end is not a block boundary
	// next turn. With no full chunk yet it stays on the last block, as before.
	const marked = chunks[lastFull >= 0 ? lastFull : chunks.length - 1];
	const last = marked?.at(-1);
	if (marked && last) marked[marked.length - 1] = { ...last, cache_control: { type: "ephemeral", ttl: "1h" } };

	return chunks.flat();
}

function toUserContent(conversation: Message[], tools: Tool[]): ClaudeContentBlock[] {
	const [first] = conversation;
	if (conversation.length === 1 && first?.role === "user") return toUnlabelledBlocks(first.content);

	// Fork: a prompt-cache breakpoint after the re-sent history (everything before the newest message),
	// so the next turn's fresh process, which starts with the same history, reads it back instead of
	// re-writing it. 1h matches the TTL Claude Code uses for its own breakpoints.
	const names = getReplayToolNames(conversation, tools);
	const last = conversation.length - 1;
	return [
		...toHistoryBlocks(conversation.slice(0, -1), names),
		...toContentBlocks(conversation.slice(-1).flatMap((message) => getReplayParts(message, last, names))),
	];
}

export function toClaudeInput(messages: Message[]): ClaudeInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const tools = getCurrentTools(messages);

	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools,
		userContent: toUserContent(conversation, tools),
	};
}

export function toStreamJsonLine(content: ClaudeContentBlock[]): string {
	return JSON.stringify({ type: "user", message: { role: "user", content } });
}
