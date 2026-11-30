import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calibration, formatCalibration, formatOpenGaps, openGaps, openGapsFromStore, sessionOpenGaps } from "../src/core/open-gaps.ts";
import type { ChatRecord } from "../src/core/contracts.ts";

let n = 0;
const call = (name: string, args: Record<string, unknown>) => {
	const id = `call_${++n}`;
	return { id, msg: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } };
};
const answer = (toolCallId: string, a: Record<string, unknown>) => ({
	role: "toolResult", toolCallId, toolName: "quiz", isError: false,
	details: { kind: "quiz", questionText: `q for ${toolCallId}`, dontKnow: false, answers: [], answeredAt: "2026-11-20T10:00:00Z", ...a },
});
/** One check on `nodeId` answered with `a`. */
const check = (nodeId: string, a: Record<string, unknown>, extra: Record<string, unknown> = {}, tool = "quiz") => {
	const c = call(tool, { nodeId, type: "check", ...extra });
	return [c.msg, answer(c.id, a)];
};
const record = (id: string, messages: unknown[], over: Partial<ChatRecord> = {}): ChatRecord => ({
	id, title: `Session ${id}`, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-20T10:00:00Z",
	messages: messages as ChatRecord["messages"],
	tree: { nodes: [{ id: "a", title: "Node A" }, { id: "b", title: "Node B" }, { id: "c", title: "Node C" }], edges: [], version: 1 },
	...over,
});

describe("open gaps", () => {
	it("classifies the last graded answer per node", () => {
		const gaps = sessionOpenGaps(record("x", [
			...check("a", { correct: false, confidence: 90 }),
			...check("b", { correct: false, confidence: 50 }),
			...check("c", { correct: true, confidence: 30 }),
		]));
		assert.deepEqual(gaps.map((g) => [g.nodeId, g.status, g.nodeTitle]), [
			["a", "confident-miss", "Node A"], ["b", "missed", "Node B"], ["c", "fragile", "Node C"],
		]);
	});

	it("a same-session clean pass does not close a gap; the latest non-clean answer is reported", () => {
		const gaps = sessionOpenGaps(record("x", [
			...check("a", { correct: false, confidence: 90 }),
			...check("a", { correct: true, confidence: 80 }),
			...check("b", { correct: true, confidence: 80 }),
			...check("b", { dontKnow: true }),
			...check("c", { correct: true, confidence: 90 }),
		]));
		assert.deepEqual(gaps.map((g) => [g.nodeId, g.status]), [["a", "confident-miss"], ["b", "dont-know"]]);
	});

	it("only a later session's clean cold retest closes a gap; the latest retest decides", () => {
		const origin = record("origin", [...check("a", { correct: false }), ...check("b", { correct: false })],
			{ updatedAt: "2026-11-01T00:00:00Z" });
		const retest = (nodeId: string, a: Record<string, unknown>, at: string, tool = "probe") => {
			const c = call(tool, { retestOf: { chatId: "origin", nodeId } });
			const r = answer(c.id, { answeredAt: at, ...a });
			return [c.msg, r];
		};
		const later = record("later", [
			...retest("a", { correct: true, confidence: 90 }, "2026-11-21T00:00:00Z"),
			...retest("b", { correct: true, confidence: 90 }, "2026-11-21T00:00:00Z"),
			...retest("b", { correct: false }, "2026-11-22T00:00:00Z"),
		]);
		const open = openGaps([origin, later], { excludeChatId: "later" });
		assert.deepEqual(open.map((s) => [s.chatId, s.gaps.map((g) => g.nodeId)]), [["origin", ["b"]]]);
		// a hesitant cold pass is not clean
		const hesitant = record("h", retest("b", { correct: true, confidence: 30 }, "2026-11-23T00:00:00Z"));
		assert.equal(openGaps([origin, hesitant]).find((s) => s.chatId === "origin")?.gaps.length, 2);
	});

	it("grade_recall records the verdict on the latest ungraded free-recall answer", () => {
		const c = call("explain", { nodeId: "c", type: "check" });
		const graded = call("grade_recall", { correct: false });
		const ok = (id: string) => ({ role: "toolResult", toolCallId: id, toolName: "grade_recall", isError: false });
		const gaps = sessionOpenGaps(record("x", [c.msg, answer(c.id, { kind: "explain", text: "my words" }), graded.msg, ok(graded.id)]));
		assert.deepEqual(gaps.map((g) => [g.nodeId, g.status]), [["c", "missed"]]);
		// the verdict never skips back past a newer "I don't know" or a dismissal to an older answer
		for (const newer of [{ kind: "explain", dontKnow: true }, { kind: "explain", dismissed: true }]) {
			const old = call("explain", { nodeId: "a", type: "check" }), latest = call("explain", { nodeId: "b", type: "check" });
			const g = call("grade_recall", { correct: true });
			const got = sessionOpenGaps(record("y", [old.msg, answer(old.id, { kind: "explain", text: "w" }), latest.msg, answer(latest.id, newer), g.msg, ok(g.id)]));
			assert.ok(!got.some((x) => x.nodeId === "a"), "a stays ungraded, not credited");
		}
		// an errored grade_recall records nothing
		const bad = call("grade_recall", { correct: false });
		assert.deepEqual(sessionOpenGaps(record("z", [c.msg, answer(c.id, { kind: "explain", text: "w" }), bad.msg, { ...ok(bad.id), isError: true }])), []);
	});

	it("ignores predictions, untagged calls, dismissals, ungraded free recall", () => {
		const gaps = sessionOpenGaps(record("x", [
			...check("a", { correct: false }, { type: "predict" }),
			...check("b", { correct: false, dismissed: true }),
			...check("c", { kind: "explain", text: "my words" }, {}, "explain"),
		]));
		assert.deepEqual(gaps, []);
		// free recall "I don't know" is a gap
		assert.equal(sessionOpenGaps(record("y", check("c", { kind: "explain", dontKnow: true }, {}, "explain")))[0]?.status, "dont-know");
		// "I know it, but can't recall it" is its own status
		assert.equal(sessionOpenGaps(record("z", check("a", { dontKnow: true, fok: true })))[0]?.status, "cant-recall");
	});

	it("skips practice sessions and the calling chat, newest first, formatted", () => {
		const miss = () => check("a", { correct: false, confidence: 75 });
		const sessions = openGaps([
			record("old", miss(), { updatedAt: "2026-11-01T00:00:00Z" }),
			record("new", miss(), { updatedAt: "2026-11-25T00:00:00Z" }),
			record("prac", miss(), { kind: "practice" }),
			record("self", miss()),
		], { excludeChatId: "self" });
		assert.deepEqual(sessions.map((s) => s.chatId), ["new", "old"]);
		const text = formatOpenGaps(sessions);
		assert.match(text, /## Session new/);
		assert.match(text, /Node A \[a\]: confident miss.*\(confidence 75\)/);
		assert.match(formatOpenGaps([]), /No open gaps/);
	});

	it("a practice problem carrying retestOf closes a gap only when solved with no hint or R0", () => {
		const origin = record("origin", [...check("a", { correct: false }), ...check("b", { correct: false })],
			{ updatedAt: "2026-11-01T00:00:00Z" });
		const result = (id: string, ts: number, isError = false) => ({ role: "toolResult", toolCallId: id, isError, timestamp: ts });
		const pose = (nodeId: string, conclude: Record<string, unknown>, ts: number, refused = false) => [
			{ role: "assistant", content: [{ type: "toolCall", id: `p_${nodeId}`, name: "problem", arguments: { statement: "s", mode: "recall", modelSolution: "m", retestOf: { chatId: "origin", nodeId } } }] },
			result(`p_${nodeId}`, ts, refused),
			{ role: "assistant", content: [{ type: "toolCall", id: `c_${nodeId}`, name: "conclude", arguments: conclude }] },
			result(`c_${nodeId}`, ts),
		];
		const practice = record("prac", [
			...pose("a", { outcome: "solvedWithHints", rung: "R0", verdict: "v" }, Date.parse("2026-11-21T00:00:00Z")),
			...pose("b", { outcome: "solvedWithHints", rung: "R2", verdict: "v" }, Date.parse("2026-11-21T00:00:00Z")),
		], { kind: "practice" });
		const open = openGaps([origin, practice]);
		assert.deepEqual(open.map((s) => [s.chatId, s.gaps.map((g) => g.nodeId)]), [["origin", ["b"]]]);
		// a pose the gate refused never borrows a verdict
		const refused = record("prac2", pose("b", { outcome: "solved", rung: null, verdict: "v" }, Date.parse("2026-11-22T00:00:00Z"), true), { kind: "practice" });
		assert.deepEqual(openGaps([origin, refused]).map((s) => s.gaps.map((g) => g.nodeId)), [["a", "b"]]);
	});
});

describe("calibration", () => {
	it("compares stated confidence with accuracy and tracks can't-recall recovery; practice and predictions are ignored", () => {
		const cal = calibration([
			record("x", [
				...check("a", { correct: true, confidence: 90 }),
				...check("b", { correct: false, confidence: 90 }),
				...check("c", { dontKnow: true, fok: true }),
				...check("c", { correct: true, confidence: 70 }),
				...check("a", { dontKnow: true }),
				...check("b", { correct: false, confidence: 90 }, { type: "predict" }),
			]),
			record("p", check("a", { correct: false, confidence: 100 }), { kind: "practice" }),
		]);
		assert.deepEqual(cal.byConfidence, [{ confidence: 70, answers: 1, correct: 1 }, { confidence: 90, answers: 2, correct: 1 }]);
		assert.equal(cal.confidentMisses, 1);
		assert.equal(cal.dontKnow, 1);
		assert.deepEqual([cal.cantRecall, cal.cantRecallRecovered, cal.sessions], [1, 1, 1]);
		assert.match(formatCalibration(cal), /said 90%: 1\/2 correct \(50%\)/);
		assert.match(formatCalibration(calibration([])), /No graded answers/);
	});

	it("many recent practice sessions never push a teaching session's gaps out of view", () => {
		const records = [
			...Array.from({ length: 70 }, (_, i) => record(`p${i}`, [], { kind: "practice" })),
			record("teach", check("a", { correct: false })),
		];
		const store = { listChats: () => records.map((r) => ({ id: r.id, kind: r.kind ?? "teach" })), getChat: (id: string) => records.find((r) => r.id === id) ?? null };
		assert.deepEqual(openGapsFromStore(store as never).map((s) => s.chatId), ["teach"]);
	});
});
