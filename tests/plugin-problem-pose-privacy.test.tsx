/**
 * Owner decision (docs/ml-math-plan.md §7): the server marks plugin practice
 * pose calls on every streamed frame and in the saved record; the model never
 * sees the mark; the client never renders a marked pose's arguments. The
 * render half reads the real server output, so the two halves cannot drift.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { LiveTurnState } from "../src/core/view.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-pose-privacy-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Unexpected network in isolated pose-privacy tests"); };
after(() => { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); });
const { preparePluginProblemType } = await import("../src/core/plugin-problems.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { runPiTurn } = await import("../src/server/pi/ui-stream.ts");
const { newUserMessage, toLlmMessages } = await import("../src/core/native-messages.ts");
const { projectView } = await import("../src/core/view.ts");
const { ToolPartRenderer } = await import("../components/plugin-renderers.tsx");

const TOOL = "fixture_problem", SECRET = "SECRET-PLUGIN-SOLUTION";
const input = { statement: "STATEMENT-TEXT", mode: "composition", modelSolution: SECRET, payload: { tests: "PAYLOAD-TESTS" } };
const definition = preparePluginProblemType({ id: "fixture", label: "Fixture", contractVersion: 1,
	tool: { toolName: TOOL, description: "Pose a fixture problem." }, problemSchema: Type.Object({ tests: Type.String() }), submissionSchema: Type.String() });
// An earlier record call of the same name: history is never reclassified.
const history: LhMessage[] = [newUserMessage("Earlier"),
	{ ...fauxAssistantMessage([fauxToolCall(TOOL, input, { id: "old" })], { stopReason: "toolUse" }), id: "old-pose" },
	{ id: "old-result", role: "toolResult", toolCallId: "old", toolName: TOOL, content: [{ type: "text", text: "Invalid" }], isError: true, timestamp: 1 },
	newUserMessage("Start")];

const sse = (text: string) => text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
async function poseTurn(mode: "acked" | "aborted-execution" | "aborted-stream") {
	const faux = createFauxCore(mode === "aborted-stream" ? { tokensPerSecond: 1000, tokenSize: { min: 1, max: 1 } } : {});
	faux.setResponses([fauxAssistantMessage([fauxText("Try this."), fauxToolCall(TOOL, input, { id: "pose" })], { stopReason: "toolUse" }), fauxAssistantMessage("Retrying later.")]);
	const contribution = { pluginId: "fixture", definition, signal: mode === "aborted-execution" ? AbortSignal.abort() : new AbortController().signal, requireActive() {} };
	const agent = createPracticeAgent({ chatId: "fixture", chatStore: { getChat: () => null } }, {
		chatId: "fixture", messages: history, engine: { model: faux.getModel(), streamFn: faux.streamSimple },
		pluginContributions: () => ({ instructions: [], tools: [], problemTypes: [contribution] }),
	});
	let canonical: LhMessage[] = [];
	const handle = runPiTurn({ agent, onFinish(messages) { canonical = messages as LhMessage[]; } });
	if (mode === "aborted-stream") agent.subscribe(event => {
		if (event.type === "message_update" && JSON.stringify(event.message.content).includes("SECRET")) handle.abort();
	});
	const wire = sse(await new Response(handle.subscribe()).text());
	// persistTurn's id stamping, so record folds can bind occurrences.
	return { wire, canonical: canonical.map((message, index) => ({ ...message, id: message.id ?? `saved-${index}` }) as LhMessage) };
}

const posePart = (messages: LhMessage[], live?: LiveTurnState) =>
	projectView(messages, live).flatMap(message => message.parts).find(part => part.type === `tool-${TOOL}` && part.toolCallId === "pose")!;
const render = (messages: LhMessage[], live?: LiveTurnState) => renderToStaticMarkup(<ToolPartRenderer part={posePart(messages, live)} />);
const streaming = (executions: LiveTurnState["executions"] = new Map()): LiveTurnState => ({ executions, inFlight: true, streamingIds: new Set(["live"]) });
function assertPrivate(html: string, label: string, statement: boolean) {
	for (const hidden of [SECRET.slice(0, 6), "modelSolution", "PAYLOAD-TESTS", "<details"]) assert.ok(!html.includes(hidden), `${label}: ${hidden}`);
	assert.equal(html.includes("STATEMENT-TEXT"), statement, `${label}: statement`);
}

test("the host marks pose calls on every carrier and the record, never history or model input", async () => {
	const { wire, canonical } = await poseTurn("acked");
	const carriers = wire.flatMap(event => ["message_start", "message_update", "message_end"].includes(event.type) ? [event.message]
		: event.type === "turn_end" ? [event.message] : event.type === "agent_end" ? event.messages : []).filter(message => message.role === "assistant");
	assert.ok(carriers.some(message => message.content.some((block: { name?: string }) => block.name === TOOL)));
	for (const message of carriers) {
		const calls = message.content.flatMap((block: { name?: string }, index: number) => block.name === TOOL ? [index] : []);
		assert.deepEqual(message.lhProblemPoses, calls.length ? calls : undefined);
	}
	const posed = canonical.find(message => message.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.id === "pose"))!;
	assert.deepEqual(posed.lhProblemPoses, [1]);
	assert.equal(canonical.find(message => message.id === "old-pose")!.lhProblemPoses, undefined);
	assert.ok(!JSON.stringify(toLlmMessages(canonical)).includes("lhProblemPoses"));
});

test("a marked pose never renders its arguments: streaming, executing, executed, acked, dangling, aborted", async () => {
	const { wire, canonical } = await poseTurn("acked");
	const user = newUserMessage("Start");
	const frame = (type: string) => ({ ...wire.findLast(event => event.type === type && event.message?.role === "assistant").message, id: "live" }) as LhMessage;
	const update = frame("message_update"), ended = frame("message_end");
	assert.ok(JSON.stringify(update.content).includes(SECRET), "the streamed frame carries the secret");

	for (const [label, message] of [["streaming", update], ["executing", ended]] as const) {
		const html = render([user, message], streaming());
		assert.match(html, /data-testid="live-tool-card"/);
		assert.match(html, /正在出题…/);
		assertPrivate(html, label, false);
	}
	// Between tool_execution_end and turn_end: the live output carries the snapshot.
	const end = wire.find(event => event.type === "tool_execution_end" && event.toolCallId === "pose");
	assert.ok(JSON.stringify(end.result).includes(SECRET));
	const executed = new Map([["pose", { isError: false, output: end.result.details, errorText: "", result: { content: end.result.content, details: end.result.details, isError: false } }]]);
	const html = render([user, ended], streaming(executed));
	assert.match(html, /data-testid="problem-card"/);
	assertPrivate(html, "executed before turn_end", true);

	assert.ok(posePart(canonical).pluginProblem, "acked poses keep the saved-contract identity");
	assertPrivate(render(canonical), "acked", true);
	const dangling = canonical.filter(message => message.role !== "toolResult" || message.toolCallId !== "pose");
	assert.equal(posePart(dangling).pluginProblem, undefined);
	assertPrivate(render(dangling), "dangling", true);

	// Control: the same streamed frame without the host mark is the old leak.
	const { lhProblemPoses: _mark, ...unmarked } = update;
	assert.ok(render([user, unmarked as LhMessage], streaming()).includes(SECRET), "the assertions discriminate");
});

test("aborted poses stay marked in the record and show the statement only", async () => {
	const execution = (await poseTurn("aborted-execution")).canonical;
	const part = posePart(execution);
	assert.equal(part.state, "output-error");
	assert.equal(part.errorText, "Operation aborted"); // chat.tsx lets exactly this text through
	assertPrivate(render(execution), "aborted execution", true);

	const stream = (await poseTurn("aborted-stream")).canonical;
	const aborted = stream.find(message => message.role === "assistant" && message.stopReason === "aborted")!;
	assert.ok(JSON.stringify(aborted.content).includes("SECRET"), "the partial secret was saved");
	assert.deepEqual(aborted.lhProblemPoses, [1]);
	assertPrivate(render(stream), "aborted stream", true);
});
