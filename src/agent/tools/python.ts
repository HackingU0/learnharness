import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { getHeadless } from "../subagents/headless.ts";
import type { PythonRunResult } from "../python/harness.ts";
import { learnerImageFromBytes } from "./learner-image.ts";
import type { PythonDetails } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";

/**
 * python (ml-math plan 3.3): run model-written code in the isolated Pyodide
 * sandbox (headless.ts runPython, png mode) and answer in TEXT only —
 * printed output, errors and the figure report; never image content (owner
 * decision, the show_image precedent). The learner never sees the code or
 * its output: `details` carries only what the card may show. With
 * show: true the teacher's figures are stored as image snapshots (the
 * show_image store); practice never shows them. A last line tells the model
 * what became of show: true.
 */

const pythonInput = Type.Object({
	code: Type.String({ description: "Python 3 source. Leave figures open — don't call plt.show() or savefig." }),
	show: Type.Optional(Type.Boolean({ description: "Show the figures to the learner (default false)." })),
});

/** Inside the 30 s tool guard, leaving room to store the figures. */
const PYTHON_DEADLINE_MS = 20_000;

/** The model's text: output, errors, the figure report. Never empty. */
function resultText(run: PythonRunResult, unshown: string[]): string {
	const sections = [
		run.stdout && `stdout:\n${run.stdout}`,
		run.stderr && `stderr:\n${run.stderr}`,
		run.error && `Error:\n${run.error}`,
		run.report,
		...unshown,
	];
	return sections.filter(Boolean).join("\n\n") || "(no output)";
}

/** What became of show: true (owner wording, 2026-11-28), after a Python
 *  error too. No line when figures were open but none was shown (the error
 *  or the "not shown" lines above say why), or when the sandbox gave no
 *  answer (no openFigures: whether a figure was open is unknown). */
function showNote(show: boolean, teacher: boolean, run: PythonRunResult, shown: number): string | undefined {
	if (!show) return undefined;
	if (!teacher) return "Not shown: practice never shows figures.";
	if (shown > 0) return `Shown to the learner: ${shown} figure(s).`;
	if (run.openFigures === 0) return "No figure was open; nothing was shown.";
	return undefined;
}

/** `display`: the teacher's chat, where show: true stores the figures.
 *  Practice passes none, so its figures are never shown. */
export function createPythonTool(display?: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot"> }): AgentTool<typeof pythonInput> {
	return {
		name: "python",
		label: "python",
		description:
			"Run Python code in an isolated sandbox with numpy, matplotlib and sympy — no network, no files, and every call starts a fresh interpreter (define everything you use). " +
			"Returns printed output, errors, and a short text report of each matplotlib figure left open (axes ranges, labels, legend, warnings); you do not see the image. " +
			"The learner never sees the code or the output. With show: true the figures are shown to the learner as images; with show: false (default) nothing is shown. " +
			"Each call has about 20 seconds.",
		parameters: pythonInput,
		execute: serverExecute("python", pythonInput, async ({ code, show }, { signal }): Promise<ImageFileResult> => {
			const run = await getHeadless().runPython({ code, mode: "png", deadlineMs: PYTHON_DEADLINE_MS, signal });
			const shown = show === true && display !== undefined;
			const figures: PythonDetails["figures"] = [];
			const unshown: string[] = [];
			if (shown) {
				for (const [index, data] of run.figures.entries()) {
					try {
						// The page's bytes are untrusted: decode and re-encode them,
						// exactly like any other image the lesson stores.
						const image = await learnerImageFromBytes(Buffer.from(data, "base64"), `figure-${index + 1}.png`, signal);
						display.chatStore.saveImageSnapshot(display.chatId, image.snapshotId, image);
						figures.push({ snapshotId: image.snapshotId, width: image.width, height: image.height });
					} catch (error) {
						signal?.throwIfAborted();
						unshown.push(`Figure ${index + 1} was not shown: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
			}
			const details: PythonDetails = { show: shown, status: run.ok ? "ok" : "error", figures };
			const text = resultText(run, unshown);
			const note = showNote(show === true, display !== undefined, run, figures.length);
			return { text: note ? `${text}\n\n${note}` : text, details };
		}),
	};
}
