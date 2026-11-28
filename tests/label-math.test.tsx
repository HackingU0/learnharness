/** Label surfaces (owner decision, Phase 1 follow-up): short tool fields such
 * as option labels and strands keep a whole-field one-line `$$…$$` inline,
 * as before column-0 promotion. Only Markdown inside a quiz option <button>
 * (noControls, owner decision 2026-11-28) loses its copy/expand controls, which
 * would nest a <button> in the option; other labels keep them. */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderWithInteractionLayers as render } from "./interaction-layer-render.tsx";
import { ToolContentResponse } from "../components/ai-elements/message.tsx";
import { QuestionDock } from "../components/question-dock.tsx";
import { AnsweredCard } from "../components/answered-card.tsx";
import { ProbeDoneCard } from "../components/artifacts/probe-done-card.tsx";
import { NodeCardText } from "../components/graph-view.tsx";
import { buildAnswer, normalizeOptions, resolveCorrect, type QuestionData } from "../src/core/question-core.ts";

const tex = String.raw;
const half = tex`$$\frac{1}{2}$$`; // a whole-field one-liner in a label
const third = tex`\[\frac{1}{3}\]`; // display math in a label
const quarter = tex`$$\frac{1}{4}$$`; // the same one-liner in a prose field

/** TeX of display and inline formulas, copy buttons, and buttons inside buttons. */
function math(html: string) {
	const { document } = parseHTML(`<html><body>${html}</body></html>`);
	const formulas = [...document.querySelectorAll(".katex[data-tex]")] as Element[];
	return {
		display: formulas.filter(node => node.closest(".katex-display")).map(node => node.getAttribute("data-tex")),
		inline: formulas.filter(node => !node.closest(".katex-display")).map(node => node.getAttribute("data-tex")),
		copies: document.querySelectorAll('[data-testid="md-copy"]').length,
		nested: document.querySelectorAll("button button").length,
	};
}
const dock = (toolName: string, input: unknown) => render(
	<QuestionDock toolName={toolName as never} toolCallId="label_math" input={input as never} expanded onExpand={() => {}} onSubmit={() => {}} />,
);
const quiz = { question: quarter, options: [{ label: half }, { label: third }], correctAnswer: half, explanation: "e" };
const ask = { question: quarter, options: [{ label: "A", description: half }, { label: "B", description: third }] };
const expected = { display: [tex`\frac{1}{4}`, tex`\frac{1}{3}`], inline: [tex`\frac{1}{2}`], copies: 1, nested: 0 };

describe("label surfaces keep a one-line $$…$$ inline and give display math no copy button", () => {
	it("label keeps one-liners inline; noControls drops only the copy button", () => {
		assert.deepEqual(math(render(<ToolContentResponse label>{half}</ToolContentResponse>)), { display: [], inline: [tex`\frac{1}{2}`], copies: 0, nested: 0 });
		assert.deepEqual(math(render(<ToolContentResponse label>{third}</ToolContentResponse>)), { display: [tex`\frac{1}{3}`], inline: [], copies: 1, nested: 0 });
		const display = render(<ToolContentResponse label noControls>{third}</ToolContentResponse>);
		assert.deepEqual(math(display), { display: [tex`\frac{1}{3}`], inline: [], copies: 0, nested: 0 });
		assert.ok(display.includes('data-testid="md-math"'), "the display wrapper stays");
		assert.deepEqual(math(render(<ToolContentResponse>{half}</ToolContentResponse>)), { display: [tex`\frac{1}{2}`], inline: [], copies: 1, nested: 0 });
	});

	it("QuestionDock option labels and ask descriptions; the question keeps display and copy", () => {
		assert.deepEqual(math(dock("quiz", quiz)), expected);
		assert.deepEqual(math(dock("ask_user_question", ask)), expected);
	});

	it("AnsweredCard option rows and descriptions are labels but not buttons: they keep their copy buttons", () => {
		const options = normalizeOptions(quiz.options);
		const quizData: QuestionData = { id: "q", kind: "quiz", question: quiz.question, mode: "single-select", options,
			correctIndices: resolveCorrect(quiz.correctAnswer, options).indices, explanation: quiz.explanation, createdAt: "2026-11-28T00:00:00.000Z" };
		const answered = { ...expected, copies: 2 }; // the question's and the \[…\] option's
		assert.deepEqual(math(render(<AnsweredCard answer={buildAnswer(quizData, { values: [half] })} input={quiz} />)), answered);
		const askData: QuestionData = { id: "a", kind: "ask", question: ask.question, mode: "single-select",
			options: normalizeOptions(ask.options), createdAt: "2026-11-28T00:00:00.000Z" };
		assert.deepEqual(math(render(<AnsweredCard answer={buildAnswer(askData, { values: ["A"] })} input={ask} />)), answered);
	});

	it("probe-done strands and graph node names; their prose fields keep display and copy", () => {
		const probe = <ProbeDoneCard part={{ state: "output-available", input: { assessment: { strands: [{ strand: half, assessment: quarter }] } }, output: { ok: true } } as never} />;
		assert.deepEqual(math(render(probe)), { display: [tex`\frac{1}{4}`], inline: [tex`\frac{1}{2}`], copies: 1, nested: 0 });
		assert.deepEqual(math(render(<NodeCardText name={half} statement={quarter} />)), { display: [tex`\frac{1}{4}`], inline: [tex`\frac{1}{2}`], copies: 1, nested: 0 });
	});

	// Owner decision (2026-11-28): the same goes for code/table copy buttons and the
	// mermaid controls — a label never gets a control that would nest in its <button>.
	it("code blocks, tables and mermaid in an option label get no controls; the prose question keeps them", () => {
		const code = "```python\nprint(1)\n```";
		const table = "| a | b |\n|---|---|\n| 1 | 2 |";
		const chart = "```mermaid\nflowchart LR\n  A --> B\n```";
		for (const body of [code, table, chart]) {
			const html = dock("quiz", { question: body, options: [{ label: body }, { label: "x" }], correctAnswer: "x", explanation: "e" });
			const { document } = parseHTML(`<html><body>${html}</body></html>`);
			assert.equal(document.querySelectorAll("button button").length, 0, `no nested buttons for ${JSON.stringify(body)}`);
			assert.equal(document.querySelectorAll('button [data-testid="md-copy"], button [data-testid="md-mermaid-expand"]').length, 0);
			const label = render(<ToolContentResponse label noControls>{body}</ToolContentResponse>);
			assert.ok(!label.includes('data-testid="md-copy"') && !label.includes('data-testid="md-mermaid-expand"'), `noControls: no controls for ${JSON.stringify(body)}`);
			const prose = render(<ToolContentResponse>{body}</ToolContentResponse>);
			assert.ok(prose.includes('data-testid="md-copy"'), `prose keeps its copy button for ${JSON.stringify(body)}`);
		}
	});
});
