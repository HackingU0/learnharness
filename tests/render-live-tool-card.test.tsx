/**
 * The LIVE tool-input card (owner, streaming round 2026-10-01): what a
 * tool call looks like while the agent writes it — Braille spinner +
 * shimmered activity label in the header (the retired bottom line's
 * text, one glimmer recipe), the streaming input watchable on expand
 * unless the tool's input is private (the practice pose's modelSolution).
 * These pins hold the working-state grammar on the card.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveToolCard } from "../components/artifacts/live-tool-card.tsx";
import { ToolPartRenderer } from "../components/plugin-renderers.tsx";

function part(tool: string, input: unknown) {
	return { type: `tool-${tool}`, toolCallId: "c1", state: "input-streaming", input };
}

describe("LiveToolCard (the working-state grammar)", () => {
	it("spinner + shimmered activity label + headline arg, input on expand", () => {
		const html = renderToStaticMarkup(<LiveToolCard part={part("read", { path: "notes.md" }) as never} />);
		assert.match(html, /data-testid="live-tool-card"/);
		assert.match(html, /data-testid="braille-spinner"/);
		// the label names the ACTUAL tool (the old bottom line's text)
		assert.match(html, /正在读取文件…/);
		// the headline argument rides the header
		assert.match(html, /notes\.md/);
		// the streaming input is shown in the expandable body
		assert.match(html, /输入（流式）/);
		assert.match(html, /notes\.md/);
	});

	it("unknown tools stay generic; jobs get their dispatch labels", () => {
		assert.match(renderToStaticMarkup(<LiveToolCard part={part("mystery_tool", {}) as never} />), /处理中…/);
		assert.match(
			renderToStaticMarkup(<LiveToolCard part={part("research", { query: "x" }) as never} />),
			/正在发起调研…/,
		);
	});

	it("no input yet renders a placeholder, not an empty pre", () => {
		const html = renderToStaticMarkup(<LiveToolCard part={part("grep", undefined) as never} />);
		assert.match(html, /<pre[^>]*>…<\/pre>/);
	});

	it("a streaming practice pose shows only the spinner + label, never its input (the hidden modelSolution)", () => {
		const html = renderToStaticMarkup(<ToolPartRenderer part={part("problem", {
			statement: "STATEMENT-TEXT", mode: "recall", target: ["n1"], modelSolution: "SECRET-MODEL-SOLUTION",
		})} />);
		assert.match(html, /data-testid="live-tool-card"/);
		assert.match(html, /data-tool="problem"/);
		assert.match(html, /data-testid="braille-spinner"/);
		// Flipped from the generic 处理中… by owner decision (docs/ml-math-plan.md §7).
		assert.match(html, /正在出题…/);
		for (const hidden of ["SECRET-MODEL-SOLUTION", "modelSolution", "STATEMENT-TEXT", "输入（流式）", "<details"]) {
			assert.ok(!html.includes(hidden), hidden);
		}
		// Other built-ins keep their watchable input through the same dispatch.
		const read = renderToStaticMarkup(<ToolPartRenderer part={part("read", { path: "notes.md" })} />);
		assert.match(read, /输入（流式）/);
		assert.match(read, /notes\.md/);
	});
});
