/**
 * Open gaps — what earlier teaching sessions left unresolved, derived
 * from the records themselves (no separate store). Per plan node, the
 * LAST non-clean graded check answer is the gap: a miss, an "I don't
 * know", a hesitant correct pick. Predictions never count — they are
 * guesses by design.
 *
 * Closing (2026-11): a pass in the SAME session (a repair's retest, the
 * closing's retest) no longer closes a gap — the step was still active
 * in his mind. Only a clean pass on a later session's cold retest closes
 * it: a probe/recall call carrying `retestOf: {chatId, nodeId}`. The
 * latest retest of a gap decides. A practice problem carrying `retestOf`
 * retests too: its conclude counts as clean when the learner solved it with
 * no hint or only R0 (an attention redirect that reveals nothing).
 *
 * Free recall (explain/recall) carries no machine verdict; the model
 * records one with grade_recall, which grades the most recent ungraded
 * free-recall answer. Plugin questions are skipped.
 */

import type { ChatRecord } from "./contracts/chat.ts";
import type { ChatStore } from "./ports.ts";
import type { LhMessage } from "./native-messages.ts";
import { normalizeQuizType, type QuestionAnswerData } from "./question-core.ts";

export type GapStatus = "missed" | "confident-miss" | "dont-know" | "cant-recall" | "fragile";

export interface OpenGap {
	nodeId: string;
	nodeTitle: string;
	status: GapStatus;
	question: string;
	confidence?: number;
	answeredAt: string;
}

export interface SessionGaps {
	chatId: string;
	title: string;
	updatedAt: string;
	gaps: OpenGap[];
}

/** Confidence at/above this on a miss = a confidently held wrong model. */
export const CONFIDENT_MISS = 70;
/** Confidence at/below this on a correct pick = fragile (possibly lucky). */
export const HESITANT_HIT = 30;

const CHECK_TOOLS = new Set(["quiz", "explain"]);
const RETEST_TOOLS = new Set(["probe", "recall"]);
const QUESTION_TOOLS = new Set([...CHECK_TOOLS, ...RETEST_TOOLS]);

interface Answered {
	tool: string;
	args: { nodeId?: unknown; type?: unknown; retestOf?: unknown };
	answer: QuestionAnswerData;
}

/** Every answered question in order, free-recall answers carrying the
 *  verdict a later grade_recall recorded. A verdict grades only the MOST
 *  RECENT answered free-recall question, and only when that one is still
 *  ungraded and was really answered (not "I don't know", not dismissed);
 *  an errored grade_recall records nothing. Dismissed answers stay in the
 *  list (for that targeting) but carry no verdict, so every consumer
 *  reads them as no evidence. */
function answeredQuestions(messages: readonly LhMessage[]): Answered[] {
	const calls = new Map<string, { tool: string; args: Answered["args"] }>();
	const verdicts = new Map<string, boolean>();
	const out: Answered[] = [];
	for (const m of messages) {
		const role = (m as { role?: string }).role;
		if (role === "assistant") {
			const content = (m as { content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			for (const block of content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
				if (block.type !== "toolCall" || !block.id) continue;
				const args = (block.arguments ?? {}) as Answered["args"] & { correct?: unknown };
				if (block.name === "grade_recall" && typeof args.correct === "boolean") verdicts.set(block.id, args.correct);
				else if (QUESTION_TOOLS.has(block.name ?? "")) calls.set(block.id, { tool: block.name!, args });
			}
		} else if (role === "toolResult") {
			const r = m as { toolCallId?: string; details?: unknown; isError?: boolean };
			if (!r.toolCallId || r.isError) continue;
			const verdict = verdicts.get(r.toolCallId);
			if (verdict !== undefined) {
				const target = out.findLast((a) => a.answer.kind === "explain");
				if (target && !target.answer.dontKnow && !target.answer.dismissed && target.answer.correct === undefined)
					target.answer = { ...target.answer, correct: verdict };
				continue;
			}
			const call = calls.get(r.toolCallId);
			const answer = r.details as QuestionAnswerData | undefined;
			if (!call || !answer || typeof answer !== "object" || !answer.answeredAt) continue;
			out.push({ ...call, answer });
		}
	}
	return out;
}

/** One session's open gaps, in node order of last gap answer — before any
 *  later session's retest is taken into account (openGaps does that). */
export function sessionOpenGaps(record: Pick<ChatRecord, "messages" | "tree">): OpenGap[] {
	const last = new Map<string, OpenGap>();
	for (const { tool, args, answer } of answeredQuestions(record.messages as LhMessage[])) {
		if (!CHECK_TOOLS.has(tool) || typeof args.nodeId !== "string") continue;
		if (normalizeQuizType(args.type) === "predict" || answer.questionType === "predict") continue;
		const status = gapStatus(answer);
		if (!status) continue; // a clean pass doesn't close; no verdict is no evidence
		last.delete(args.nodeId); // re-insert: keeps last-answer order
		last.set(args.nodeId, {
			nodeId: args.nodeId,
			nodeTitle: record.tree?.nodes.find((n) => n.id === args.nodeId)?.title ?? args.nodeId,
			status,
			question: answer.questionText,
			...(answer.confidence !== undefined ? { confidence: answer.confidence } : {}),
			answeredAt: answer.answeredAt,
		});
	}
	return [...last.values()];
}

/** null = a clean pass; undefined = no verdict recorded. */
function gapStatus(a: QuestionAnswerData): GapStatus | null | undefined {
	if (a.dismissed) return undefined;
	if (a.dontKnow) return a.fok ? "cant-recall" : "dont-know";
	if (typeof a.correct !== "boolean") return undefined;
	if (!a.correct) return (a.confidence ?? 0) >= CONFIDENT_MISS ? "confident-miss" : "missed";
	return a.confidence !== undefined && a.confidence <= HESITANT_HIT ? "fragile" : null;
}

const gapKey = (chatId: string, nodeId: string) => `${chatId}\u0000${nodeId}`;

/** The latest cold retest of each gap across all sessions: clean or not. */
function latestRetests(records: Iterable<ChatRecord>): Map<string, { clean: boolean; at: string }> {
	const out = new Map<string, { clean: boolean; at: string }>();
	for (const r of records) {
		for (const { tool, args, answer } of answeredQuestions(r.messages as LhMessage[])) {
			const ref = args.retestOf as { chatId?: unknown; nodeId?: unknown } | undefined;
			if (!RETEST_TOOLS.has(tool) || typeof ref?.chatId !== "string" || typeof ref.nodeId !== "string" || ref.chatId === r.id) continue;
			const status = gapStatus(answer);
			if (status === undefined) continue;
			note(gapKey(ref.chatId, ref.nodeId), status === null, answer.answeredAt);
		}
		for (const { ref, clean, at } of practiceRetests(r)) note(gapKey(ref.chatId, ref.nodeId), clean, at);
	}
	return out;

	function note(key: string, clean: boolean, at: string) {
		const prev = out.get(key);
		if (!prev || prev.at <= at) out.set(key, { clean, at });
	}
}

const CLEAN_RUNGS = new Set([null, undefined, "R0"]);

/** Practice problems that cold-retest a gap, paired with their conclude.
 *  Only a problem the gate accepted and a conclude that succeeded count
 *  (both toolResults non-error); a refused pose never borrows the active
 *  problem's verdict. */
function practiceRetests(r: ChatRecord): Array<{ ref: { chatId: string; nodeId: string }; clean: boolean; at: string }> {
	type Ref = { chatId: string; nodeId: string };
	const out: Array<{ ref: Ref; clean: boolean; at: string }> = [];
	const poses = new Map<string, Ref | null>();
	const concludes = new Map<string, boolean>();
	let posed: Ref | null = null;
	for (const m of r.messages as LhMessage[]) {
		const role = (m as { role?: string }).role;
		if (role === "assistant") {
			const content = (m as { content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			for (const block of content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
				if (block.type !== "toolCall" || !block.id) continue;
				const args = (block.arguments ?? {}) as { retestOf?: { chatId?: unknown; nodeId?: unknown }; outcome?: unknown; rung?: unknown };
				if (block.name === "problem") {
					const ref = args.retestOf;
					poses.set(block.id, typeof ref?.chatId === "string" && typeof ref.nodeId === "string" && ref.chatId !== r.id
						? { chatId: ref.chatId, nodeId: ref.nodeId } : null);
				} else if (block.name === "conclude") {
					concludes.set(block.id, (args.outcome === "solved" || args.outcome === "solvedWithHints") && CLEAN_RUNGS.has(args.rung as string | null | undefined));
				}
			}
		} else if (role === "toolResult") {
			const res = m as { toolCallId?: string; isError?: boolean; timestamp?: number };
			if (!res.toolCallId || res.isError) continue;
			if (poses.has(res.toolCallId)) posed = poses.get(res.toolCallId)!;
			else if (concludes.has(res.toolCallId)) {
				if (posed) out.push({
					ref: posed,
					clean: concludes.get(res.toolCallId)!,
					at: typeof res.timestamp === "number" ? new Date(res.timestamp).toISOString() : r.updatedAt,
				});
				posed = null;
			}
		}
	}
	return out;
}

/** Every teaching session with open gaps, most recent first. */
export function openGaps(records: Iterable<ChatRecord>, opts: { excludeChatId?: string; limit?: number } = {}): SessionGaps[] {
	const all = [...records];
	const retests = latestRetests(all);
	const out: SessionGaps[] = [];
	for (const r of all) {
		if (r.kind === "practice" || r.id === opts.excludeChatId) continue;
		const gaps = sessionOpenGaps(r).filter((g) => {
			const t = retests.get(gapKey(r.id, g.nodeId));
			return !(t?.clean && t.at > g.answeredAt);
		});
		if (gaps.length) out.push({ chatId: r.id, title: r.title, updatedAt: r.updatedAt, gaps });
	}
	out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	return opts.limit ? out.slice(0, opts.limit) : out;
}

/** Two windows, so practice can never crowd teaching out: the 40 most
 *  recent teaching/self-study records (where gaps come from) and the 60
 *  most recent of every kind (where retests come from).
 *  ponytail: a fresh read per call; an index if libraries grow huge. */
function recentRecords(store: Pick<ChatStore, "listChats" | "getChat">): ChatRecord[] {
	const list = store.listChats();
	const ids = new Set([...list.filter((c) => c.kind !== "practice").slice(0, 40), ...list.slice(0, 60)].map((c) => c.id));
	return [...ids].map((id) => store.getChat(id)).filter((r): r is ChatRecord => r !== null);
}

/** The one read both list_open_gaps and the home screen's count use. */
export function openGapsFromStore(store: Pick<ChatStore, "listChats" | "getChat">, opts: { excludeChatId?: string } = {}): SessionGaps[] {
	return openGaps(recentRecords(store), { ...opts, limit: 8 });
}

// ─── calibration: how well his judgments have matched reality ────────────────

export interface Calibration {
	/** Graded multiple-choice answers per stated confidence (0–100). */
	byConfidence: Array<{ confidence: number; answers: number; correct: number }>;
	confidentMisses: number;
	dontKnow: number;
	/** "I know it, but can't recall it" answers, and how many of those nodes
	 *  passed cleanly later in the same session (the cue brought it back). */
	cantRecall: number;
	cantRecallRecovered: number;
	sessions: number;
}

/** Derived from teaching and self-study records — no store, no score: only
 *  how his own judgments compared with his results. */
export function calibration(records: Iterable<ChatRecord>): Calibration {
	const by = new Map<number, { answers: number; correct: number }>();
	const cal: Calibration = { byConfidence: [], confidentMisses: 0, dontKnow: 0, cantRecall: 0, cantRecallRecovered: 0, sessions: 0 };
	for (const r of records) {
		if (r.kind === "practice") continue;
		const answered = answeredQuestions(r.messages as LhMessage[]).filter(({ args, answer }) =>
			normalizeQuizType(args.type) !== "predict" && answer.questionType !== "predict");
		if (answered.length === 0) continue;
		cal.sessions++;
		const waiting = new Set<string>(); // nodes with an unrecovered can't-recall
		for (const { args, answer } of answered) {
			const node = typeof args.nodeId === "string" ? args.nodeId : undefined;
			const status = gapStatus(answer);
			if (answer.dontKnow) {
				if (answer.fok) { cal.cantRecall++; if (node) waiting.add(node); } else cal.dontKnow++;
				continue;
			}
			if (status === null && node && waiting.delete(node)) cal.cantRecallRecovered++;
			if (status === "confident-miss") cal.confidentMisses++;
			if (answer.confidence !== undefined && typeof answer.correct === "boolean") {
				const b = by.get(answer.confidence) ?? { answers: 0, correct: 0 };
				b.answers++;
				if (answer.correct) b.correct++;
				by.set(answer.confidence, b);
			}
		}
	}
	cal.byConfidence = [...by.entries()].sort(([a], [b]) => a - b).map(([confidence, b]) => ({ confidence, ...b }));
	return cal;
}

export function calibrationFromStore(store: Pick<ChatStore, "listChats" | "getChat">): Calibration {
	return calibration(recentRecords(store));
}

/** The tool's text rendering (model-facing). */
export function formatCalibration(c: Calibration): string {
	if (c.sessions === 0) return "No graded answers yet — nothing to compare his judgments against.";
	const pct = (n: number, d: number) => `${Math.round((100 * n) / d)}%`;
	return [
		`From ${c.sessions} recent teaching/self-study session(s):`,
		"Stated confidence → actual accuracy:",
		...c.byConfidence.map((b) => `- said ${b.confidence}%: ${b.correct}/${b.answers} correct (${pct(b.correct, b.answers)})`),
		`Confident misses (≥${CONFIDENT_MISS}% and wrong): ${c.confidentMisses}`,
		`"I don't know": ${c.dontKnow}`,
		`"I know it, but can't recall it": ${c.cantRecall}` +
			(c.cantRecall ? ` — ${c.cantRecallRecovered} passed cleanly later in the same session` : ""),
	].join("\n");
}

const STATUS_TEXT: Record<GapStatus, string> = {
	"confident-miss": "confident miss — a firmly held wrong model",
	missed: "missed",
	"dont-know": "didn't know",
	"cant-recall": "felt known but couldn't recall — a cue may bring it back",
	fragile: "correct but hesitant — fragile",
};

/** The tool's text rendering (model-facing, English like every tool text). */
export function formatOpenGaps(sessions: readonly SessionGaps[]): string {
	if (sessions.length === 0) return "No open gaps in earlier teaching sessions.";
	const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 199)}…` : s).replace(/\s+/g, " ");
	return sessions
		.map((s) => [
			`## ${s.title} (last active ${s.updatedAt.slice(0, 10)}, id ${s.chatId})`,
			...s.gaps.map((g) =>
				`- ${g.nodeTitle} [${g.nodeId}]: ${STATUS_TEXT[g.status]}${g.confidence !== undefined ? ` (confidence ${g.confidence})` : ""}, ${g.answeredAt.slice(0, 10)}\n  last check: ${clip(g.question)}`),
		].join("\n"))
		.join("\n\n");
}
