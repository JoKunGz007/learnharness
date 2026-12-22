/**
 * Claude Code transcript replay (src/agent/claude-code/transcript.ts).
 *
 * The CLI makes one model call per input user message, so earlier turns are
 * rendered as labelled text inside the single user message it receives.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage, Message, SystemMessage, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

import { toClaudeInput, toStreamJsonLine, type ClaudeContentBlock } from "../src/agent/claude-code/transcript.ts";

/** Fork: replay is split into several text blocks (cache breakpoint); the label tests check the text, not the split. */
function replayText(content: ClaudeContentBlock[]): string {
	return content.map((block) => { assert.equal(block.type, "text"); return block.type === "text" ? block.text : ""; }).join("\n\n");
}

const READ_TOOL: Tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } };
const WRITE_TOOL: Tool = { name: "write", description: "Write a file", parameters: { type: "object", properties: {} } };
const SCREENSHOT_TOOL: Tool = { name: "screenshot", description: "Capture the screen", parameters: { type: "object", properties: {} } };

function system(fields: Partial<SystemMessage>): SystemMessage {
	return { role: "system", content: "", timestamp: 0, ...fields };
}

function user(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "claude-code-cli",
		provider: "claude-code",
		model: "opus",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function toolResult(toolName: string, content: ToolResultMessage["content"], isError = false, toolCallId = `${toolName}-1`): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content, isError, timestamp: 0 };
}

test("system prompt joins all system content, then the live sections", () => {
	const messages: Message[] = [
		system({ content: "You are a tutor.", sections: { goals: "Teach TCP.", style: "Be brief." } }),
		user("hi"),
		system({ content: "The learner switched topics.", sections: { goals: "Teach TLS.", style: null } }),
		user("next"),
	];
	assert.equal(toClaudeInput(messages).systemPrompt, "You are a tutor.\n\nThe learner switched topics.\n\nTeach TLS.");
});

test("tools reflect toolsAdded minus toolsRemoved", () => {
	const messages: Message[] = [
		system({ content: "p", toolsAdded: [READ_TOOL, WRITE_TOOL] }),
		user("hi"),
		system({ toolsRemoved: [{ name: "read" }] }),
		user("next"),
	];
	assert.deepEqual(
		toClaudeInput(messages).tools.map((t) => t.name),
		["write"],
	);
});

test("single user message passes through as text", () => {
	const input = toClaudeInput([system({ content: "p" }), user("what is a socket?")]);
	assert.deepEqual(input.userContent, [{ type: "text", text: "what is a socket?" }]);
});

// Fork: the last re-sent history block carries a prompt-cache breakpoint; the newest message is its own block.
const CC = { cache_control: { type: "ephemeral", ttl: "1h" } } as const;

test("history renders user, assistant text, tool call name+JSON args and tool result text in order before the latest user message", () => {
	const messages: Message[] = [
		system({ content: "p", toolsAdded: [READ_TOOL] }),
		user([{ type: "text", text: "open notes.md" }]),
		assistant([
			{ type: "text", text: "Reading it." },
			{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes.md" } },
		]),
		toolResult("read", [{ type: "text", text: "# Notes" }]),
		assistant([{ type: "text", text: "It has a heading." }]),
		user("summarise it"),
	];
	const expected = [
		"[user]\nopen notes.md",
		"[assistant]\nReading it.",
		'[tool call mcp__learnharness__read] {"path":"notes.md"}',
		"[tool result mcp__learnharness__read]\n# Notes",
		"[assistant]\nIt has a heading.",
	].join("\n\n");
	assert.deepEqual(toClaudeInput(messages).userContent, [{ type: "text", text: expected, ...CC }, { type: "text", text: "[user]\nsummarise it" }]);
});

test("error tool results are marked as errors in the replay", () => {
	const messages: Message[] = [
		system({ content: "p", toolsAdded: [READ_TOOL] }),
		user("open missing.md"),
		assistant([{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "missing.md" } }]),
		toolResult("read", [{ type: "text", text: "ENOENT" }], true),
		user("why?"),
	];
	const expected = [
		"[user]\nopen missing.md",
		'[tool call mcp__learnharness__read] {"path":"missing.md"}',
		"[tool result mcp__learnharness__read error]\nENOENT",
	].join("\n\n");
	assert.deepEqual(toClaudeInput(messages).userContent, [{ type: "text", text: expected, ...CC }, { type: "text", text: "[user]\nwhy?" }]);
});

test("images in user and tool-result content become base64 image blocks", () => {
	const messages: Message[] = [
		system({ content: "p", toolsAdded: [SCREENSHOT_TOOL] }),
		user([
			{ type: "text", text: "look" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]),
		assistant([{ type: "toolCall", id: "screenshot-1", name: "screenshot", arguments: {} }]),
		toolResult("screenshot", [{ type: "image", data: "BBBB", mimeType: "image/jpeg" }]),
		user("compare"),
	];
	assert.deepEqual(toClaudeInput(messages).userContent, [
		{ type: "text", text: "[user]\nlook" },
		{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		{ type: "text", text: "[tool call mcp__learnharness__screenshot] {}\n\n[tool result mcp__learnharness__screenshot]" },
		{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" }, ...CC },
		{ type: "text", text: "[user]\ncompare" },
	]);
});

test("transcript ending on a tool result renders as history with no trailing user turn", () => {
	const messages: Message[] = [
		system({ content: "p", toolsAdded: [READ_TOOL] }),
		user("open notes.md"),
		assistant([{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes.md" } }]),
		toolResult("read", [{ type: "text", text: "# Notes" }]),
	];
	const expected = ["[user]\nopen notes.md", '[tool call mcp__learnharness__read] {"path":"notes.md"}'].join("\n\n");
	assert.deepEqual(toClaudeInput(messages).userContent, [{ type: "text", text: expected, ...CC }, { type: "text", text: "[tool result mcp__learnharness__read]\n# Notes" }]);
});

test("a same-name call from a different provider and its result retain their original labels", () => {
	const messages: Message[] = [
		system({ toolsAdded: [READ_TOOL] }),
		user("compare notes"),
		{ ...assistant([{ type: "toolCall", id: "other-1", name: "read", arguments: { path: "a" } }]), api: "openai-completions", provider: "openai" },
		toolResult("read", [{ type: "text", text: "A" }], false, "other-1"),
		assistant([{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "b" } }]),
		toolResult("read", [{ type: "text", text: "B" }]),
	];
	const expected = [
		"[user]\ncompare notes",
		'[tool call read] {"path":"a"}',
		"[tool result read]\nA",
		'[tool call mcp__learnharness__read] {"path":"b"}',
		"[tool result mcp__learnharness__read]\nB",
	].join("\n\n");
	const canonical = JSON.stringify(messages);
	assert.equal(replayText(toClaudeInput(messages).userContent), expected);
	assert.equal(JSON.stringify(messages), canonical);
});

test("a replay result gets an MCP label only for a preceding call with the same ID and raw name", () => {
	const messages: Message[] = [
		system({ toolsAdded: [READ_TOOL, WRITE_TOOL] }),
		toolResult("read", [{ type: "text", text: "Before the call" }]),
		assistant([
			{ type: "toolCall", id: "read-1", name: "read", arguments: {} },
			{ type: "toolCall", id: "read-2", name: "read", arguments: {} },
		]),
		toolResult("write", [{ type: "text", text: "Wrong name" }], false, "read-2"),
		toolResult("read", [{ type: "text", text: "No call" }], false, "read-3"),
		toolResult("read", [{ type: "text", text: "Match" }]),
	];
	const expected = [
		"[tool result read]\nBefore the call",
		"[tool call mcp__learnharness__read] {}",
		"[tool call mcp__learnharness__read] {}",
		"[tool result write]\nWrong name",
		"[tool result read]\nNo call",
		"[tool result mcp__learnharness__read]\nMatch",
	].join("\n\n");
	assert.equal(replayText(toClaudeInput(messages).userContent), expected);
});

test("unknown, already-namespaced and colliding tool labels stay as recorded", () => {
	const prefixed = "mcp__learnharness__read";
	const messages: Message[] = [
		system({ toolsAdded: [READ_TOOL, { ...READ_TOOL, name: prefixed }] }),
		assistant([
			{ type: "toolCall", id: "read-1", name: "read", arguments: {} },
			{ type: "toolCall", id: "unknown-1", name: "unknown_tool", arguments: {} },
			{ type: "toolCall", id: "external-1", name: "mcp__other__weather", arguments: {} },
			{ type: "toolCall", id: `${prefixed}-1`, name: prefixed, arguments: {} },
		]),
		toolResult("read", [{ type: "text", text: "A" }]),
		toolResult(prefixed, [{ type: "text", text: "B" }]),
	];
	const expected = [
		"[tool call read] {}",
		"[tool call unknown_tool] {}",
		"[tool call mcp__other__weather] {}",
		`[tool call ${prefixed}] {}`,
		"[tool result read]\nA",
		`[tool result ${prefixed}]\nB`,
	].join("\n\n");
	assert.equal(replayText(toClaudeInput(messages).userContent), expected);
});

test("a reused call ID is ambiguous and leaves both calls and the result unchanged", () => {
	const call = { type: "toolCall" as const, id: "read-1", name: "read", arguments: {} };
	const messages: Message[] = [system({ toolsAdded: [READ_TOOL] }), assistant([call, { ...call }]), toolResult("read", [])];
	const expected = "[tool call read] {}\n\n[tool call read] {}\n\n[tool result read]";
	assert.equal(replayText(toClaudeInput(messages).userContent), expected);
});

test("a call and result without a usable ID retain their original labels", () => {
	const id = " ";
	const messages: Message[] = [
		system({ toolsAdded: [READ_TOOL] }),
		assistant([{ type: "toolCall", id, name: "read", arguments: {} }]),
		toolResult("read", [], false, id),
	];
	assert.equal(replayText(toClaudeInput(messages).userContent), "[tool call read] {}\n\n[tool result read]");
});

test("a previously declared tool no longer exposed by the new child keeps its original name", () => {
	const messages: Message[] = [
		system({ toolsAdded: [READ_TOOL] }),
		user("open notes.md"),
		assistant([{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes.md" } }]),
		toolResult("read", [{ type: "text", text: "# Notes" }]),
		system({ toolsRemoved: [{ name: "read" }] }),
		user("next"),
	];
	const expected = [
		"[user]\nopen notes.md",
		'[tool call read] {"path":"notes.md"}',
		"[tool result read]\n# Notes",
		"[user]\nnext",
	].join("\n\n");
	const input = toClaudeInput(messages);
	assert.deepEqual(input.tools, []);
	assert.equal(replayText(input.userContent), expected);
});

test("thinking blocks are omitted from replay", () => {
	const messages: Message[] = [
		user("hi"),
		assistant([
			{ type: "thinking", thinking: "secret plan" },
			{ type: "text", text: "Hello." },
		]),
		user("bye"),
	];
	assert.deepEqual(toClaudeInput(messages).userContent, [{ type: "text", text: "[user]\nhi\n\n[assistant]\nHello.", ...CC }, { type: "text", text: "[user]\nbye" }]);
});

// Fork: a cache entry matches only on whole blocks, so full history chunks must reappear unchanged
// next turn, and the breakpoint must sit on a boundary that survives (the last full chunk).
test("full history chunks are stable across turns and carry the breakpoint", () => {
	// A lesson: one user message, then answers arrive as tool results.
	const lesson = (rounds: number): Message[] => [
		user("teach me"),
		...Array.from({ length: rounds }, (_, i) => [
			assistant([{ type: "toolCall", id: `q-${i}`, name: "quiz", arguments: { n: i } }]),
			toolResult("quiz", [{ type: "text", text: `answer ${i}` }]),
		]).flat(),
	];
	const strip = (blocks: object[]) => blocks.map((block) => ({ ...block, cache_control: undefined }));
	const marked = (blocks: { cache_control?: unknown }[]) => blocks.flatMap((block, i) => (block.cache_control ? [i] : []));

	const earlier = toClaudeInput(lesson(6)).userContent; // history 12 = one full chunk + 4
	const later = toClaudeInput(lesson(11)).userContent; // history 22 = two full chunks + 6
	assert.equal(earlier.length, 3);
	assert.deepEqual(marked(earlier), [0]);
	assert.equal(later.length, 4);
	assert.deepEqual(marked(later), [1]);
	assert.deepEqual(strip(later)[0], strip(earlier)[0]);
});

test('toStreamJsonLine emits {"type":"user","message":{"role":"user","content":[...]}}', () => {
	assert.deepEqual(JSON.parse(toStreamJsonLine([{ type: "text", text: "hi" }])), {
		type: "user",
		message: { role: "user", content: [{ type: "text", text: "hi" }] },
	});
});
