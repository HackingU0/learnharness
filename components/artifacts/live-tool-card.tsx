"use client";

import { ChevronRight } from "lucide-react";
import { BrailleSpinner } from "@/components/braille-spinner";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { toolActivityLabel } from "@/src/core";
import type { ArtifactPartProps } from "@/src/core";
import { tr } from "@/src/core";

/** Tools whose input never reaches the DOM, not even while it streams:
 * the practice pose carries its hidden modelSolution; python, its code.
 * Plugin poses have plugin-defined names, so they join by the host's part
 * mark instead. */
const PRIVATE_INPUT_TOOLS = new Set(["problem", "python"]);

/**
 * The LIVE tool-input card (owner, streaming round 2026-10-01): what a
 * tool call looks like while the agent WRITES it. A tool part sits in
 * `input-streaming` for its whole execution (the bridge defers
 * input-available to tool_execution_end), so this card IS the working
 * state — spinner + shimmered activity label in the header (the retired
 * transcript bottom line's text, same recipe as the thinking row), and
 * the streaming input itself watchable on expand — except for
 * PRIVATE_INPUT_TOOLS, whose card is the spinner + label alone. The
 * moment the call settles, the part re-renders through the artifact
 * registry and the quiet settled card replaces this one.
 *
 * The one working-state grammar everywhere (owner): Braille spinner +
 * Shimmer(duration 1) — the thinking row, this card, the sidebar row.
 */
interface StreamingToolPart {
	type: string;
	state: string;
	toolCallId: string;
	input?: unknown;
	/** A host-marked plugin practice pose (core/view.ts). */
	pluginProblemPose?: boolean;
}

export function LiveToolCard({ part }: ArtifactPartProps) {
	const p = part as StreamingToolPart;
	const tool = p.type.replace(/^tool-/, "");
	// A marked plugin pose is a practice pose: the native pose's label.
	const activity = toolActivityLabel(p.pluginProblemPose ? "problem" : tool);
	const status = <>
		<BrailleSpinner label={tr(`${activity} — 进行中`, `${activity} — live`)} />
		<Shimmer duration={1} className="text-xs">
			{activity}
		</Shimmer>
	</>;
	if (p.pluginProblemPose || PRIVATE_INPUT_TOOLS.has(tool)) {
		return (
			<div data-testid="live-tool-card" data-tool={tool} className="my-1 flex w-full max-w-2xl select-none items-center gap-2 text-xs text-muted-foreground">
				{status}
			</div>
		);
	}
	const inp = (p.input ?? {}) as Record<string, unknown>;
	// The headline argument (ToolCallCard's rule, shown as given): path for
	// read/ls, pattern for find/grep, session for list_propositions.
	let arg = "";
	if (typeof inp.path === "string" && inp.path) arg = inp.path;
	else if (typeof inp.pattern === "string" && inp.pattern) arg = inp.pattern;
	else if (typeof inp.session === "string" && inp.session) arg = inp.session;

	const hasInput = p.input != null && Object.keys(inp).length > 0;

	return (
		<details
			data-testid="live-tool-card"
			data-tool={tool}
			className="group my-1 w-full max-w-2xl select-none"
		>
			<summary className="flex cursor-pointer list-none items-center gap-2 text-xs text-muted-foreground [&::-webkit-details-marker]:hidden">
				{status}
				{arg && <span className="truncate">{arg}</span>}
				<ChevronRight className="size-3 shrink-0 opacity-50 transition-transform group-open:rotate-90" />
			</summary>
			<div className="mt-2 rounded-xl border bg-card p-3 text-xs">
				<div className="mb-1 font-medium uppercase tracking-wide text-muted-foreground">{tr("输入（流式）", "Input (streaming)")}</div>
				<pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
					{hasInput ? JSON.stringify(p.input, null, 2) : "…"}
				</pre>
			</div>
		</details>
	);
}
