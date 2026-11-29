/**
 * The synchronous `python` tool (docs/ml-math-plan.md 3.3) with a fake
 * executor: the owner-approved wording, a text-only model result, figure
 * snapshots for the teacher's show: true only, registration and the Settings
 * switch, the card (never the code or its output, in any state), and the
 * surfaces that must stay silent about it (export, side chat). The real
 * sandbox is covered by python-sandbox.test.ts and the release smoke.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createCanvas } from "@napi-rs/canvas";
import { createFauxCore } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { headlessOverride, type HeadlessApi, type PythonRequest } from "../src/agent/subagents/headless.ts";
import { failure, type PythonRunResult } from "../src/agent/python/harness.ts";
import { createPythonTool } from "../src/agent/tools/python.ts";
import { createProberTools, createTeacherTools } from "../src/agent/tools.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { CONVERSATION_TOOL_NAMES, composeInstructions, createPracticeAgent, createProberAgent, createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { effectivePromptSegments } from "../src/agent/prompt-segments.ts";
import { VOICE_LANGUAGE_RULE, withOutputLanguage } from "../src/agent/output-language.ts";
import { createToolBridge } from "../src/agent/claude-code/tool-bridge.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { toolActivityLabel } from "../src/core/pending.ts";
import { messageMarkdown, sessionMarkdown } from "../src/core/session-markdown.ts";
import { sideChatLessonDocument } from "../src/core/side-chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { LhViewPart } from "../src/core/view.ts";
import type { ImageSnapshot, PythonDetails } from "../src/core/contracts.ts";
import type { ChatStore, JobStore } from "../src/core/ports.ts";
import { ToolPartRenderer } from "../components/plugin-renderers.tsx";
import { artifactRenderers } from "../components/artifacts/index.ts";
import { PythonCard } from "../components/artifacts/python-card.tsx";
import { ImagePresentation } from "../components/artifacts/image-card.tsx";
import { ChatActionsContext } from "../components/chat.tsx";
import { SessionMermaidContext } from "../components/session-overlay.tsx";

const CODE = "import numpy as np\nSECRET_CODE_MARKER = np.linalg.det([[2, 1], [1, 3]])\nprint(SECRET_CODE_MARKER)";
const STDOUT = "STDOUT_MARKER 5.000000000000001\n";
const REPORT = "Figure 1 (6.4 × 4.8 in):\n  Axes 1: title \"Loss\"; x [0, 10]; y [0, 1]; 1 lines, 0 collections, 0 images, 0 patches";
const TRACEBACK = "Traceback (most recent call last):\n  File \"<python>\", line 2, in <module>\n    SECRET_CODE_MARKER = undefined_name\nNameError: name 'undefined_name' is not defined";

function png(width: number, height: number): string {
	const canvas = createCanvas(width, height);
	const context = canvas.getContext("2d");
	context.fillStyle = "white";
	context.fillRect(0, 0, width, height);
	context.fillStyle = "#1f77b4";
	context.fillRect(4, 4, width / 2, height / 2);
	return canvas.toBuffer("image/png").toString("base64");
}

const okRun = (figures: string[] = []): PythonRunResult => ({ ok: true, stdout: STDOUT, stderr: "", figures, report: figures.length ? REPORT : "" });

/** The executor seam: every runPython request, answered by `answer`. */
let answer: (request: PythonRequest) => Promise<PythonRunResult> = async () => okRun();
const requests: PythonRequest[] = [];
const fake: HeadlessApi = {
	available: () => true,
	unavailableReason: () => null,
	runDemo: async () => { throw new Error("unexpected demo"); },
	runPython: (request) => { requests.push(request); return answer(request); },
	pythonUnavailableReason: () => null,
	renderSvg: async () => { throw new Error("unexpected render"); },
	renderPdfPages: async () => { throw new Error("unexpected render"); },
};
before(() => { headlessOverride.current = fake; });
after(() => { headlessOverride.current = undefined; });

function snapshotStore() {
	const saved: { chatId: string; snapshotId: string; image: ImageSnapshot }[] = [];
	const chatStore = { getChat: () => null, saveImageSnapshot: (chatId: string, snapshotId: string, image: ImageSnapshot) => { saved.push({ chatId, snapshotId, image }); } };
	return { saved, chatStore: chatStore as unknown as ChatStore };
}

const jobStore = {} as JobStore;
const teacherCtx = (chatStore: ChatStore) => ({ chatId: "chat_python", chatStore, jobStore, spawn: () => {} });
const practiceCtx = { chatId: "chat_practice", chatStore: { getChat: () => null } };

type Result = Awaited<ReturnType<ReturnType<typeof createPythonTool>["execute"]>>;
const textOf = (result: Result) => result.content.map((block) => (block.type === "text" ? block.text : "")).join("");

describe("python: the tool the model sees", () => {
	it("carries the owner-approved description and parameter wording verbatim", () => {
		const tool = createPythonTool();
		assert.equal(tool.name, "python");
		assert.equal(
			tool.description,
			"Run Python code in an isolated sandbox with numpy, matplotlib and sympy — no network, no files, and every call starts a fresh interpreter (define everything you use). Returns printed output, errors, and a short text report of each matplotlib figure left open (axes ranges, labels, legend, warnings); you do not see the image. The learner never sees the code or the output. With show: true the figures are shown to the learner as images; with show: false (default) nothing is shown. Each call has about 20 seconds.",
		);
		const schema = tool.parameters as unknown as { properties: Record<string, { type: string; description: string }>; required: string[] };
		assert.deepEqual(schema.required, ["code"]);
		assert.equal(schema.properties.code!.type, "string");
		assert.equal(schema.properties.code!.description, "Python 3 source. Leave figures open — don't call plt.show() or savefig.");
		assert.equal(schema.properties.show!.type, "boolean");
		assert.equal(schema.properties.show!.description, "Show the figures to the learner (default false).");
	});

	it("the registries' argument heal never rewrites code, and heals a string-encoded show", () => {
		const { chatStore } = snapshotStore();
		for (const tool of [createTeacherTools(teacherCtx(chatStore)).python!, practiceTools(practiceCtx).python!]) {
			for (const code of ["print('a\\nb')\nx = 1", "plt.title(r\"$\\alpha$ 损失\")", "[1, 2, 3]", "\"x\"", "{\"a\": 1}", "true", "null", "3"]) {
				assert.equal((tool.prepareArguments!({ code }) as { code: unknown }).code, code, code);
			}
			assert.deepEqual(tool.prepareArguments!({ code: "1", show: "true" }), { code: "1", show: true });
		}
	});

	it("runs the code in png mode with a 20 s deadline and the call's abort signal", async () => {
		requests.length = 0;
		await createPythonTool().execute("c1", { code: CODE });
		assert.equal(requests.length, 1);
		assert.equal(requests[0]!.code, CODE);
		assert.equal(requests[0]!.mode, "png");
		assert.equal(requests[0]!.deadlineMs, 20_000);
		assert.ok(requests[0]!.signal instanceof AbortSignal);
	});

	it("answers in text only: output, errors and the figure report, never image content", async () => {
		const figure = png(64, 48);
		const { chatStore } = snapshotStore();
		answer = async () => ({ ...okRun([figure]), stderr: "STDERR_MARKER\n" });
		const shown = await createTeacherTools(teacherCtx(chatStore)).python!.execute("c1", { code: CODE, show: true });
		assert.ok(shown.content.every((block) => block.type === "text"), "no image part, ever");
		// Owner decision 2026-11-28: show: true now ends with a confirmation line.
		assert.equal(textOf(shown), `stdout:\n${STDOUT}\n\nstderr:\nSTDERR_MARKER\n\n\n${REPORT}\n\nShown to the learner: 1 figure(s).`);
		assert.ok(!JSON.stringify(shown).includes(figure.slice(0, 40)), "no figure bytes anywhere in the result");

		answer = async () => failure(TRACEBACK, { stdout: "partial\n" });
		const failed = await createPythonTool().execute("c2", { code: CODE });
		assert.equal(textOf(failed), `stdout:\npartial\n\n\nError:\n${TRACEBACK}`);
		assert.equal(failed.isError, undefined, "a Python error is a normal result the model reads and fixes");
		assert.deepEqual(failed.details, { show: false, status: "error", figures: [] });

		answer = async () => failure("Time limit reached; Python was stopped.", { timedOut: true });
		assert.equal(textOf(await createPythonTool().execute("c3", { code: "while True: pass" })), "Error:\nTime limit reached; Python was stopped.");

		answer = async () => ({ ok: true, stdout: "", stderr: "", figures: [], report: "" });
		assert.equal(textOf(await createPythonTool().execute("c4", { code: "x = 1" })), "(no output)");
	});

	it("stores the teacher's figures as image snapshots on show: true; details carry ids and sizes only", async () => {
		const { saved, chatStore } = snapshotStore();
		answer = async () => okRun([png(64, 48), png(30, 20)]);
		const result = await createTeacherTools(teacherCtx(chatStore)).python!.execute("c1", { code: CODE, show: true });
		const details = result.details as PythonDetails;
		assert.equal(details.show, true);
		assert.equal(details.status, "ok");
		assert.equal(saved.length, 2);
		assert.deepEqual(details.figures, saved.map(({ snapshotId, image }) => ({ snapshotId, width: image.width, height: image.height })));
		assert.deepEqual(details.figures.map(({ width, height }) => [width, height]), [[64, 48], [30, 20]]);
		for (const { chatId, snapshotId, image } of saved) {
			assert.equal(chatId, "chat_python");
			assert.equal(image.mimeType, "image/png");
			assert.equal(createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex"), snapshotId);
		}
		assert.deepEqual(Object.keys(details).sort(), ["figures", "show", "status"]);
		for (const hidden of ["SECRET_CODE_MARKER", "STDOUT_MARKER", "Loss"]) assert.ok(!JSON.stringify(details).includes(hidden), hidden);
	});

	it("stores nothing for show: false, for practice, or for a failed run", async () => {
		const { saved, chatStore } = snapshotStore();
		answer = async () => okRun([png(64, 48)]);
		const quiet = await createTeacherTools(teacherCtx(chatStore)).python!.execute("c1", { code: CODE });
		assert.deepEqual(quiet.details, { show: false, status: "ok", figures: [] });
		assert.match(textOf(quiet), /Figure 1 \(6\.4 × 4\.8 in\)/, "the model still gets the figure report");
		const practice = await practiceTools(practiceCtx).python!.execute("c2", { code: CODE, show: true });
		assert.deepEqual(practice.details, { show: false, status: "ok", figures: [] }, "practice never shows figures");
		answer = async () => failure(TRACEBACK);
		const failed = await createTeacherTools(teacherCtx(chatStore)).python!.execute("c3", { code: CODE, show: true });
		assert.deepEqual(failed.details, { show: true, status: "error", figures: [] });
		assert.equal(saved.length, 0);
	});

	it("tells the model when a figure could not be stored, and shows the rest", async () => {
		const { saved, chatStore } = snapshotStore();
		answer = async () => okRun([Buffer.from("not a png").toString("base64"), png(20, 10)]);
		const result = await createTeacherTools(teacherCtx(chatStore)).python!.execute("c1", { code: CODE, show: true });
		// Owner decision 2026-11-28: the confirmation line counts only the figures shown.
		assert.match(textOf(result), /\n\nFigure 1 was not shown: .+\n\nShown to the learner: 1 figure\(s\)\.$/);
		assert.equal(saved.length, 1);
		assert.deepEqual((result.details as PythonDetails).figures.map(({ width }) => width), [20]);
		assert.equal((result.details as PythonDetails).status, "ok");
	});

	it("ends a show: true call with what became of it (owner wording, 2026-11-28)", async () => {
		const { chatStore } = snapshotStore();
		const teacher = createTeacherTools(teacherCtx(chatStore)).python!;
		const practice = practiceTools(practiceCtx).python!;
		const run = async (tool: typeof teacher, result: PythonRunResult, show?: boolean) => {
			answer = async () => result;
			return textOf(await tool.execute("c1", show === undefined ? { code: CODE } : { code: CODE, show }));
		};
		const plain = `stdout:\n${STDOUT}\n\n${REPORT}`;
		assert.equal(await run(teacher, okRun([png(64, 48), png(30, 20)]), true), `${plain}\n\nShown to the learner: 2 figure(s).`);
		assert.equal(await run(teacher, { ...okRun(), openFigures: 0 }, true), `stdout:\n${STDOUT}\n\nNo figure was open; nothing was shown.`);
		assert.equal(await run(teacher, { ok: true, stdout: "", stderr: "", figures: [], openFigures: 0, report: "" }, true), "(no output)\n\nNo figure was open; nothing was shown.");
		assert.equal(await run(practice, okRun([png(64, 48)]), true), `${plain}\n\nNot shown: practice never shows figures.`);
		assert.equal(await run(practice, failure(TRACEBACK), true), `Error:\n${TRACEBACK}\n\nNot shown: practice never shows figures.`);
		// Owner decision 2026-11-28: "no figure was open" holds after a Python
		// error too (the code raised before plotting).
		assert.equal(await run(teacher, { ...failure(TRACEBACK), openFigures: 0 }, true), `Error:\n${TRACEBACK}\n\nNo figure was open; nothing was shown.`);
		// No line: show off, figures open but none shown, or no answer from the sandbox.
		for (const tool of [teacher, practice]) {
			assert.equal(await run(tool, okRun([png(64, 48)])), plain);
			assert.equal(await run(tool, okRun([png(64, 48)]), false), plain);
		}
		assert.equal(await run(teacher, { ...failure(TRACEBACK), openFigures: 1, report: REPORT }, true), `Error:\n${TRACEBACK}\n\n${REPORT}`);
		assert.equal(await run(teacher, failure("Time limit reached; Python was stopped.", { timedOut: true }), true), "Error:\nTime limit reached; Python was stopped.");
		const tooLarge = "Figure 1 (6.4 × 4.8 in):\n  Axes 1: x [0, 1]; y [0, 1]; 0 lines, 1 collections, 0 images, 0 patches\n  Not shown: the PNG is 1.6 MB; the limit is 1.0 MB.";
		assert.equal(await run(teacher, { ...okRun(), openFigures: 1, report: tooLarge }, true), `stdout:\n${STDOUT}\n\n${tooLarge}`);
		assert.doesNotMatch(await run(teacher, okRun([Buffer.from("not a png").toString("base64")]), true), /Shown to the learner|No figure was open/);
	});

	it("rejects when the turn aborts, without storing anything", async () => {
		const { saved, chatStore } = snapshotStore();
		answer = (request) => new Promise((_, reject) => request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true }));
		const controller = new AbortController();
		const call = createTeacherTools(teacherCtx(chatStore)).python!.execute("c1", { code: CODE, show: true }, controller.signal);
		setTimeout(() => controller.abort(), 10);
		await assert.rejects(call, /aborted/i);
		assert.equal(saved.length, 0);
	});
});

describe("python: registration and the Settings switch", () => {
	const engine = () => { const faux = createFauxCore({}); return { model: faux.getModel(), streamFn: faux.streamSimple }; };
	const names = (agent: { state: { tools: { name: string }[] } }) => agent.state.tools.map((tool) => tool.name);
	const { chatStore } = snapshotStore();
	const proberCtx = { ...teacherCtx(chatStore), deliver: () => {} };

	it("the teacher and practice carry python, on by default; the prober does not", () => {
		assert.ok(names(createTeacherAgent(teacherCtx(chatStore), { engine: engine() })).includes("python"));
		assert.ok(names(createPracticeAgent(practiceCtx, { engine: engine() })).includes("python"));
		assert.ok(!names(createProberAgent(proberCtx, { engine: engine() })).includes("python"));
		assert.ok(!("python" in createProberTools(proberCtx)));
		assert.ok((CONVERSATION_TOOL_NAMES as readonly string[]).includes("python"), "reserved from plugins");
	});

	it("switching python off removes it from the teacher and from practice, and nothing else", () => {
		const off = { python: false };
		assert.deepEqual(names(createTeacherAgent(teacherCtx(chatStore), { engine: engine(), toolToggles: off })).sort(),
			names(createTeacherAgent(teacherCtx(chatStore), { engine: engine() })).filter((name) => name !== "python").sort());
		assert.deepEqual(names(createPracticeAgent(practiceCtx, { engine: engine(), toolToggles: off })).sort(),
			names(createPracticeAgent(practiceCtx, { engine: engine() })).filter((name) => name !== "python").sort());
		assert.equal(parseAgentSettingsBody({ tools: { python: false } }).ok, true, "the settings write side accepts the key");
	});

	it("switching python off also leaves its prompt fragment out; on, the prompts compose as before (owner, 2026-11-28)", () => {
		const compose = (kind: "teacher" | "practice", without?: string) => withOutputLanguage(effectivePromptSegments(kind, {})
			.filter((s) => s.path !== without).map((s) => s.sourceText.trim()).filter(Boolean).join("\n\n---\n\n"), VOICE_LANGUAGE_RULE);
		for (const [kind, fragment] of [["teacher", "teacher/45-python.md"], ["practice", "practice/05-python.md"]] as const) {
			const on = composeInstructions(kind);
			assert.equal(on, compose(kind));
			for (const toggles of [{}, { python: true }, { research: false, demo: false, visual: false, pdf: false }]) {
				assert.equal(composeInstructions(kind, undefined, toggles), on, JSON.stringify(toggles));
			}
			const off = composeInstructions(kind, undefined, { python: false });
			assert.equal(off, compose(kind, fragment));
			assert.ok(off.length < on.length);
		}
		assert.equal(composeInstructions("prober", undefined, { python: false }), composeInstructions("prober"));
		// The practice sentence still reads as the end of the side tools.
		assert.ok(composeInstructions("practice").includes("he references a file — read it.\n\n---\n\n`python` (isolated numpy/matplotlib/sympy, fresh each call) is for private checks: solve the problem yourself, then check the model solution's numbers with it before posing; when a submission claims an expression, you may compare it with yours at a few test points. Its results are for your judgment only — never reveal more than the hint ladder allows.\n\n---\n\n"));
		// The agents' actual prompts follow the switch, with or without prompt switches.
		for (const opts of [{}, { promptSwitches: {} }]) {
			const teacher = (toolToggles?: { python: boolean }) => createTeacherAgent(teacherCtx(chatStore), { engine: engine(), toolToggles, ...opts }).state.systemPrompt;
			const practice = (toolToggles?: { python: boolean }) => createPracticeAgent(practiceCtx, { engine: engine(), toolToggles, ...opts }).state.systemPrompt;
			assert.equal(teacher(), composeInstructions("teacher"));
			assert.equal(teacher({ python: false }), compose("teacher", "teacher/45-python.md"));
			assert.equal(practice(), composeInstructions("practice"));
			assert.equal(practice({ python: false }), compose("practice", "practice/05-python.md"));
		}
	});

	it("names its activity while it runs", () => {
		assert.equal(toolActivityLabel("python"), "正在运行 Python…");
	});

	it("is exposed to Claude Code through the MCP bridge with its exact schema", async () => {
		const tool = createPythonTool();
		const bridge = await createToolBridge([{ name: tool.name, description: tool.description, parameters: tool.parameters }]);
		const server = (JSON.parse(bridge.mcpConfig) as { mcpServers: Record<string, { url: string; headers: { Authorization: string } }> }).mcpServers.learnharness!;
		const client = new Client({ name: "test", version: "0" });
		try {
			await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: server.headers.Authorization } } }));
			const { tools } = await client.listTools();
			assert.deepEqual(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
				[{ name: "python", description: tool.description, inputSchema: JSON.parse(JSON.stringify(tool.parameters)) }]);
			assert.deepEqual(bridge.allowedTools, ["mcp__learnharness__python"]);
		} finally {
			await client.close();
			await bridge.close();
		}
	});
});

describe("python: the learner's card", () => {
	const SNAPSHOT = "a".repeat(64);
	const part = (state: string, extra: Record<string, unknown> = {}): LhViewPart => ({ type: "tool-python", toolCallId: "c1", state, input: { code: CODE, show: true }, ...extra });
	const render = (node: ReactNode) => renderToStaticMarkup(
		<ChatActionsContext.Provider value={{ chatId: "chat_python", syncFromServer: async () => {}, sendText: () => {}, openSetup: () => {} }}>{node}</ChatActionsContext.Provider>,
	);
	// null = renders nothing: owner decision 2026-11-28 drops the muted
	// failure line (tr('Python 运行失败', 'Python run failed')) for every
	// run that did not succeed; the model still reads the error.
	const states: [string, LhViewPart, RegExp | null][] = [
		["streaming", part("input-streaming"), /正在运行 Python…/],
		["show: false", part("output-available", { output: { show: false, status: "ok", figures: [] } }), /已用 Python 核对/],
		["practice (show is never set)", part("output-available", { output: { show: false, status: "ok", figures: [] }, input: { code: CODE, show: true } }), /已用 Python 核对/],
		["show: true", part("output-available", { output: { show: true, status: "ok", figures: [{ snapshotId: SNAPSHOT, width: 922, height: 691 }] } }), /正在加载图片…/],
		["show: true with no figure", part("output-available", { output: { show: true, status: "ok", figures: [] } }), /已用 Python 核对/],
		["a Python error", part("output-available", { output: { show: true, status: "error", figures: [] } }), null],
		["an aborted call", part("output-error", { errorText: `Operation aborted ${CODE}` }), null],
		["an interrupted call (no result)", part("input-available"), null],
		["a malformed payload", part("output-available", { output: { code: CODE } }), null],
	];
	for (const [name, toolPart, shows] of states) {
		it(`${name}: ${shows?.source ?? "nothing"}, never the code or its output`, () => {
			const html = render(<ToolPartRenderer part={{ ...toolPart, result: { content: [{ type: "text", text: `stdout:\n${STDOUT}${TRACEBACK}` }], details: toolPart.output as never, isError: false } }} />);
			if (shows) assert.match(html, shows);
			else assert.equal(html, "");
			for (const hidden of ["SECRET_CODE_MARKER", "numpy", "STDOUT_MARKER", "Traceback", "<details", "<pre", "输入"]) assert.ok(!html.includes(hidden), `${name}: ${hidden}`);
		});
	}

	it("show: true renders each figure from its snapshot, nothing else", () => {
		const html = render(<PythonCard part={part("output-available", { output: { show: true, status: "ok", figures: [{ snapshotId: SNAPSHOT, width: 1, height: 1 }, { snapshotId: "b".repeat(64), width: 1, height: 1 }] } }) as never} />);
		assert.equal(html.match(/正在加载图片…/g)?.length, 2);
		assert.ok(!html.includes("已用 Python 核对"));
		// Without a chat there is no snapshot to load.
		assert.match(renderToStaticMarkup(<PythonCard part={part("output-available", { output: { show: true, status: "ok", figures: [{ snapshotId: SNAPSHOT, width: 1, height: 1 }] } }) as never} />), /无法加载图片快照。/);
	});

	it("a loaded figure sits on white with the Figure label, download and fullscreen", () => {
		const data = png(40, 30);
		const html = renderToStaticMarkup(
			<SessionMermaidContext.Provider value={{ openMermaid: () => {}, openFigure: () => {} }}>
				<ImagePresentation image={{ mimeType: "image/png", data, width: 40, height: 30, path: "figure-1.png" }} figure />
			</SessionMermaidContext.Provider>,
		);
		assert.ok(html.includes(`src="data:image/png;base64,${data}"`));
		assert.match(html, /overflow-hidden rounded-lg bg-white/);
		assert.match(html, />插图</);
		assert.match(html, /alt="插图"/);
		assert.match(html, /data-testid="image-download"/);
		assert.match(html, /data-testid="image-open"/);
		// show_image keeps its own label and holder.
		const image = renderToStaticMarkup(<ImagePresentation image={{ mimeType: "image/png", data, width: 40, height: 30, path: "/a/photo.png" }} />);
		assert.match(image, />图片</);
		assert.ok(!image.includes("bg-white"));
	});

	it("is the registered renderer for python parts", () => {
		assert.equal(artifactRenderers.python, PythonCard);
	});
});

describe("python: surfaces that stay silent", () => {
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const assistant = (id: string, content: unknown[]) => ({ id, role: "assistant", content, api: "openai-completions", provider: "test", model: "test", usage, stopReason: "toolUse", timestamp: 1 });
	const messages = [
		{ id: "u1", role: "user", content: "Why is the determinant 5?", timestamp: 0 },
		assistant("a1", [{ type: "text", text: "Let me check the product." }, { type: "toolCall", id: "py1", name: "python", arguments: { code: CODE, show: true } }]),
		{ id: "r1", role: "toolResult", toolCallId: "py1", toolName: "python", content: [{ type: "text", text: `stdout:\n${STDOUT}\n\n${REPORT}` }], details: { show: true, status: "ok", figures: [{ snapshotId: "a".repeat(64), width: 922, height: 691 }] }, isError: false, timestamp: 2 },
		assistant("a2", [{ type: "text", text: "It is 2·3 − 1·1 = 5." }]),
	] as unknown as LhMessage[];

	it("the session export writes nothing for python calls or results", () => {
		const markdown = sessionMarkdown(messages, { anchors: false });
		assert.match(markdown, /Let me check the product\./);
		assert.match(markdown, /It is 2·3 − 1·1 = 5\./);
		for (const hidden of ["python", "SECRET_CODE_MARKER", "STDOUT_MARKER", "Loss", "result delivered"]) assert.ok(!markdown.includes(hidden), hidden);
		assert.equal(messageMarkdown(messages[2]!, "r1"), null);
	});

	it("the side chat's lesson document omits python calls and results", () => {
		const document = sideChatLessonDocument(messages);
		assert.match(document, /It is 2·3 − 1·1 = 5\./);
		for (const hidden of ["python", "SECRET_CODE_MARKER", "STDOUT_MARKER", "Loss"]) assert.ok(!document.includes(hidden), hidden);
	});
});
