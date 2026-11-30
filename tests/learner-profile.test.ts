/** The learner profile: storage, the system-prompt tail, update_profile, the
 *  shared fragment, and the retestOf-first schema order. */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentBuildOptions } from "../src/agent/teacher-agent.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-learner-profile-"));
process.env.LH_DATA_DIR = TMP_DATA;
after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const { composeInstructions, createProberAgent, createTeacherAgent, createPracticeAgent, createSelfStudyAgent } = await import("../src/agent/teacher-agent.ts");
const { effectivePromptSegments } = await import("../src/agent/prompt-segments.ts");
const { sanitizeUserSettings, LEARNER_PROFILE_MAX_CHARS } = await import("../src/core/settings.ts");
const { parseLearnerSettingsBody } = await import("../src/server/settings-body.ts");
const { appendLearnerProfile } = await import("../src/server/chat-handler.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { probeQuizInputSchema, probeExplainInputSchema } = await import("../src/core/question-core.ts");
const { problemInputObject } = await import("../src/agent/tools/practice.ts");

const FRAGMENT = "shared/18-learner-profile.md";
const AGENTS = ["prober", "teacher", "practice", "self-study"] as const;

function engine() {
	const faux = createFauxCore({});
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

const ctx = {
	chatId: "c1",
	chatStore: { getChat: () => ({ messages: [] }) } as never,
	jobStore: null as never,
	spawn: () => {},
	deliver: () => {},
	appendProfile: appendLearnerProfile,
};
const BUILDERS = {
	prober: (opts: AgentBuildOptions) => createProberAgent(ctx, opts),
	teacher: (opts: AgentBuildOptions) => createTeacherAgent(ctx, opts),
	practice: (opts: AgentBuildOptions) => createPracticeAgent(ctx, opts),
	"self-study": (opts: AgentBuildOptions) => createSelfStudyAgent(ctx, opts),
};

const stored = () => settingsStore.readSettings()?.learner;
const put = (body: unknown) => PUT(
	new Request("http://test/api/settings/learner", { method: "PUT", body: JSON.stringify(body) }),
	{ params: Promise.resolve({ section: "learner" }) },
);

describe("learner profile storage", () => {
	const clean = (learner: unknown) => sanitizeUserSettings({ version: 1, learner })!.learner;

	it("sanitize: non-strings drop, overlong truncates, empty is absent", () => {
		assert.deepEqual(clean({ profile: 7 }), {});
		assert.deepEqual(clean("junk"), {});
		assert.deepEqual(clean({ profile: "" }), {});
		assert.deepEqual(clean({ profile: "  \n " }), {});
		assert.deepEqual(clean({ profile: " ".repeat(LEARNER_PROFILE_MAX_CHARS) + "late text" }), {});
		assert.deepEqual(clean({ profile: "studied derivatives" }), { profile: "studied derivatives" });
		assert.equal(clean({ profile: "x".repeat(LEARNER_PROFILE_MAX_CHARS + 1) })!.profile!.length, LEARNER_PROFILE_MAX_CHARS);
		assert.equal(sanitizeUserSettings({ version: 1 })!.learner, undefined);
	});

	it("the section PUT saves and clears; bad bodies are 400 and write nothing", async () => {
		assert.equal((await put({ profile: "AP Calculus" })).status, 200);
		assert.deepEqual(stored(), { profile: "AP Calculus" });
		for (const body of [{ profile: 7 }, { profile: "x".repeat(LEARNER_PROFILE_MAX_CHARS + 1) }]) {
			assert.equal((await put(body)).status, 400);
			assert.deepEqual(stored(), { profile: "AP Calculus" });
		}
		const cleared = await put({ profile: "" });
		assert.deepEqual((await cleared.json()).settings.learner, {});
		assert.equal(parseLearnerSettingsBody(null).ok, false);
	});
});

describe("learner profile in the system prompt", () => {
	const PROFILE = "Current courses: AP Chemistry";
	const TAIL = `\n\n---\n\n## About the learner (written by the learner)\n\n${PROFILE}`;
	const pluginContributions = () => ({ instructions: ["PLUGIN INSTRUCTIONS"], tools: [] });

	for (const kind of AGENTS) {
		it(`${kind}: a non-empty profile ends the prompt, even after plugin instructions; empty adds nothing`, () => {
			const base = { engine: engine(), chatId: "c1" };
			assert.ok(BUILDERS[kind]({ ...base, learnerProfile: PROFILE }).state.systemPrompt.endsWith(TAIL));
			const withPlugin = BUILDERS[kind]({ ...base, learnerProfile: PROFILE, pluginContributions }).state.systemPrompt;
			assert.ok(withPlugin.endsWith(`PLUGIN INSTRUCTIONS${TAIL}`));
			for (const learnerProfile of [undefined, "", "  "]) {
				const prompt = BUILDERS[kind]({ ...base, learnerProfile }).state.systemPrompt;
				assert.ok(!prompt.includes("## About the learner (written by the learner)"));
			}
			assert.ok(!composeInstructions(kind).includes(PROFILE), "the cached composition stays profile-free");
		});

		it(`${kind}: composes and lists the shared fragment`, () => {
			const segment = effectivePromptSegments(kind, {}).find((s) => s.path === FRAGMENT);
			assert.ok(segment?.shared);
			assert.ok(composeInstructions(kind).includes(segment.sourceText.trim()));
			assert.doesNotMatch(segment.sourceText, /wait for the answer|ask, then end your turn|one question per turn/i);
		});
	}
});

describe("update_profile", () => {
	for (const kind of AGENTS) {
		it(`${kind}: registers the tool`, () => {
			assert.ok(BUILDERS[kind]({ engine: engine() }).state.tools.some((t) => t.name === "update_profile"));
		});
	}

	it("the description carries the whole proposal rule", () => {
		const { description } = BUILDERS.teacher({ engine: engine() }).state.tools.find((t) => t.name === "update_profile")!;
		for (const rule of [/long-lived/, /courses/, /foundations/, /purpose/, /preferences/, /learner (has )?(told|stated)/, /no guesses/i, /sensitive/, /ask_user_question/, /Yes\s?\/\s?No/, /between problems/, /explicit yes/, /exact line/, /one or two proposals/]) {
			assert.match(description, rule);
		}
	});

	const call = (addition: string) =>
		BUILDERS.teacher({ engine: engine() }).state.tools.find((t) => t.name === "update_profile")!.execute("call", { addition });

	it("appends one line, keeping other settings", async () => {
		settingsStore.writeSettings({ version: 1, graph: { enabled: false } });
		assert.notEqual((await call("studied derivatives")).isError, true);
		await call("  learning\nfor ML  ");
		assert.deepEqual(stored(), { profile: "studied derivatives\nlearning for ML" });
		assert.equal(settingsStore.readSettings()?.graph?.enabled, false);
	});

	it("fills the cap exactly, then rejects with an error and writes nothing", async () => {
		const full = "x".repeat(LEARNER_PROFILE_MAX_CHARS - 2);
		settingsStore.writeSettings({ version: 1, learner: { profile: full } });
		const over = await call("yz");
		assert.equal(over.isError, true);
		assert.deepEqual(stored(), { profile: full });
		assert.notEqual((await call("y")).isError, true);
		assert.deepEqual(stored(), { profile: `${full}\ny` });
	});
});

describe("retestOf leads the schemas", () => {
	for (const [name, schema] of Object.entries({ probe: probeQuizInputSchema, recall: probeExplainInputSchema, problem: problemInputObject })) {
		it(name, () => assert.equal(Object.keys(schema.properties)[0], "retestOf"));
	}
});
