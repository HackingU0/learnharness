import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ASSET_ORIGIN, FONT_FILES } from "./assets.ts";

/**
 * The Python sandbox page (design P): Pyodide on the helper page's main
 * thread, a fresh document per call (headless.ts runs it). This module holds
 * the page itself and the Node-side reading of what it returns. Everything
 * the page returns is untrusted: model code can reach the page's JS through
 * Pyodide's `js` module, so the result is shape-checked and capped here.
 */

export type PythonMode = "png" | "svg";

export interface PythonRunResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	/** png mode: base64 PNGs, one per open figure (at most MAX_FIGURES);
	 *  svg mode: the single figure as SVG text. */
	figures: string[];
	/** How many figures the code left open, drawn or not; absent when the
	 *  sandbox gave no answer. */
	openFigures?: number;
	/** Text report of the open figures, then any warnings. */
	report: string;
	error?: string;
	timedOut?: boolean;
	/** The sandbox itself failed (runtime files, helper, page boot), not the
	 *  code; `error` may then name local paths and developer commands. */
	unavailable?: boolean;
}

/** The sandbox loads these and only these (setup-pyodide.mjs fetches the same set). */
export const PYODIDE_PACKAGES = ["numpy", "matplotlib", "sympy"] as const;
export const MAX_FIGURES = 4;
/** Per stream, in characters: the first and last halves are kept. */
export const STREAM_LIMIT = 16_000;
/** Per figure: raw PNG bytes, or SVG characters. */
export const FIGURE_LIMIT = 1 << 20;
const TEXT_LIMIT = 200;
const NOTE_LIMIT = 20;

/** The executor page's meta CSP. Network fetch, XHR and beacon are also
 * failed by the request guard, but WebSocket never reaches it: only
 * connect-src stops that. No worker-src: main-thread Pyodide needs none. */
export const EXECUTOR_CSP = `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${ASSET_ORIGIN}; connect-src ${ASSET_ORIGIN}`;

/**
 * Runs once per document, before the user's code. Matplotlib setup: the Agg
 * backend (MPLBACKEND, set at load), the CJK font with the measured hardened
 * recipe (CJK family first wherever matplotlib lists families; DejaVu first
 * either loses the fallback or breaks every $…$ label), constrained layout,
 * glyph-path SVG with a fixed hash salt, and plt.show() as a no-op. Warnings
 * and matplotlib's logged warnings become report notes instead of stderr.
 */
export const PYTHON_PRELUDE = String.raw`
import base64, io, json, linecache, logging, math, sys, traceback, warnings
import matplotlib
import matplotlib.font_manager as fm
import matplotlib.pyplot as plt
import matplotlib.style

def _lh_setup():
    for p in ("/fonts/NotoSansSC-Regular.otf", "/fonts/NotoSansSC-Bold.otf"): fm.fontManager.addfont(p)
    FAM = next(e.name for e in fm.fontManager.ttflist if e.fname == "/fonts/NotoSansSC-Regular.otf")
    for params in (matplotlib.rcParams, matplotlib.rcParamsDefault, *matplotlib.style.library.values()):
        for key in ("font.sans-serif", "font.serif"):
            if key in params: params[key] = [FAM, *[f for f in params[key] if f != FAM]]
    matplotlib.rcParams["font.family"] = matplotlib.rcParamsDefault["font.family"] = [FAM, "DejaVu Sans"]
    fm.fontManager.defaultFamily["ttf"] = FAM
    for params in (matplotlib.rcParams, matplotlib.rcParamsDefault):
        params["figure.constrained_layout.use"] = True
        params["svg.fonttype"] = "path"
        params["svg.hashsalt"] = "learnharness"
    plt.show = lambda *args, **kwargs: None

_lh_notes = {}

def _lh_note(text):
    _lh_notes[text] = _lh_notes.get(text, 0) + 1

def _lh_showwarning(message, category, filename, lineno, file=None, line=None):
    _lh_note(f"{category.__name__}: {message}" + (f" (line {lineno})" if filename == "<python>" else ""))

class _LhLogged(logging.Handler):
    def emit(self, record):
        _lh_note(f"matplotlib: {record.getMessage()}")

warnings.showwarning = _lh_showwarning
# Pyodide's Agg backend passes float coordinates on every draw; fig.show()
# under Agg only says it cannot show. Neither tells the code anything.
warnings.filterwarnings("ignore", message=r"The \w+ parameter as float was deprecated")
warnings.filterwarnings("ignore", message=r"FigureCanvasAgg is non-interactive")
logging.getLogger("matplotlib").addHandler(_LhLogged(logging.WARNING))
_lh_setup()

def _lh_num(value):
    value = float(value)
    return value if math.isfinite(value) else None

def _lh_describe(fig):
    axes = []
    for ax in fig.axes:
        legend = ax.get_legend()
        axes.append({
            "title": ax.get_title() or ax.get_title("left") or ax.get_title("right"),
            "xlabel": ax.get_xlabel(), "ylabel": ax.get_ylabel(),
            "xlim": [_lh_num(v) for v in ax.get_xlim()], "ylim": [_lh_num(v) for v in ax.get_ylim()],
            "xscale": ax.get_xscale(), "yscale": ax.get_yscale(),
            "legend": [t.get_text() for t in legend.get_texts()] if legend else [],
            "lines": len(ax.lines), "collections": len(ax.collections), "images": len(ax.images),
            "patches": len(ax.patches), "texts": len(ax.texts),
        })
    width, height = fig.get_size_inches()
    return {"size": [_lh_num(width), _lh_num(height)], "suptitle": fig.get_suptitle(), "axes": axes}

def _lh_draw(fig, mode, limit):
    if mode == "svg":
        out = io.StringIO()
        fig.savefig(out, format="svg", metadata={"Date": None})
        data, size = out.getvalue(), len(out.getvalue())
    else:
        out = io.BytesIO()
        fig.savefig(out, format="png", dpi=144, facecolor="white")
        size = len(out.getvalue())
        data = base64.b64encode(out.getvalue()).decode("ascii")
    return {"tooLarge": size} if size > limit else {"data": data}

def _lh_run(code, mode, max_figures, limit):
    _lh_notes.clear()
    linecache.cache["<python>"] = (len(code), None, code.splitlines(True), "<python>")
    error = None
    try:
        exec(compile(code, "<python>", "exec"), {"__name__": "__main__"})
    except SystemExit as exc:
        if exc.code not in (None, 0): error = f"SystemExit: {exc.code}"
    except BaseException as exc:
        tb = exc.__traceback__
        while tb is not None and tb.tb_frame.f_code.co_filename != "<python>": tb = tb.tb_next
        error = "".join(traceback.format_exception(type(exc), exc, tb)).rstrip()
    figures = []
    nums = plt.get_fignums()
    if error is None and mode == "svg" and len(nums) != 1:
        error = f"svg mode needs exactly one open matplotlib figure; {len(nums)} are open."
    for i, num in enumerate(nums):
        fig = plt.figure(num)
        try:
            info = _lh_describe(fig)
        except Exception as exc:
            info = {"size": [None, None], "suptitle": "", "axes": [], "describeError": f"{type(exc).__name__}: {exc}"}
        if error is None and i < max_figures:
            try:
                info.update(_lh_draw(fig, mode, limit))
            except Exception as exc:
                error = f"Figure {i + 1} could not be drawn: " + "".join(traceback.format_exception_only(type(exc), exc)).strip()
        figures.append(info)
    for stream in (sys.stdout, sys.stderr):
        try: stream.flush()
        except Exception: pass
    return json.dumps({"error": error, "figures": figures, "notes": list(_lh_notes.items())})
`;

/** The whole page: meta CSP, boot (Pyodide, packages, fonts, prelude), run. */
export function executorHtml(): string {
	// Fonts land at the paths the recipe names.
	const fonts = FONT_FILES.map((file) => [file, `/fonts/${file.replace(".gb2312", "")}`]);
	const constants = {
		ORIGIN: ASSET_ORIGIN,
		PACKAGES: PYODIDE_PACKAGES,
		FONTS: fonts,
		PRELUDE: PYTHON_PRELUDE,
		MAX_FIGURES,
		STREAM_LIMIT,
		FIGURE_LIMIT,
	};
	// `<` escaped so nothing in the data can close the script element.
	const data = JSON.stringify(constants).replace(/</g, "\\u003c");
	return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${EXECUTOR_CSP}"><script>
const { ORIGIN, PACKAGES, FONTS, PRELUDE, MAX_FIGURES, STREAM_LIMIT, FIGURE_LIMIT } = ${data};
const capture = () => {
  let head = "", tail = "", total = 0;
  const decoder = new TextDecoder(), half = STREAM_LIMIT / 2;
  const add = (text) => {
    total += text.length;
    const room = half - head.length;
    if (room > 0) { head += text.slice(0, room); text = text.slice(room); }
    if (text) { tail += text; if (tail.length > STREAM_LIMIT) tail = tail.slice(-half); }
  };
  return {
    write: (bytes) => { add(decoder.decode(bytes, { stream: true })); return bytes.length; },
    text: () => {
      add(decoder.decode());
      const kept = tail.slice(-half), omitted = total - head.length - kept.length;
      return omitted > 0 ? head + "\\n… [" + omitted + " characters omitted] …\\n" + kept : head + kept;
    },
  };
};
window.__lhBoot = (async () => {
  const t0 = performance.now(), base = ORIGIN + "/pyodide/";
  const { loadPyodide } = await import(base + "pyodide.mjs");
  const py = await loadPyodide({ indexURL: base, packageBaseUrl: base, env: { MPLBACKEND: "Agg" }, stdin: () => null, stdout: () => {}, stderr: () => {} });
  const interpreterMs = performance.now() - t0, failures = [];
  await py.loadPackage(PACKAGES, { messageCallback: () => {}, errorCallback: (message) => failures.push(message) });
  if (failures.length) throw new Error("could not load " + PACKAGES.join(", ") + ": " + failures.join("; "));
  py.FS.mkdirTree("/fonts");
  for (const [file, target] of FONTS) {
    const response = await fetch(ORIGIN + "/fonts/" + file);
    if (!response.ok) throw new Error("font " + file + ": HTTP " + response.status);
    py.FS.writeFile(target, new Uint8Array(await response.arrayBuffer()));
  }
  const packagesMs = performance.now() - t0;
  py.runPython(PRELUDE);
  window.__lhPy = py;
  return { interpreterMs: Math.round(interpreterMs), packagesMs: Math.round(packagesMs), readyMs: Math.round(performance.now() - t0) };
})();
window.__lhRun = async (code, mode) => {
  await window.__lhBoot;
  const py = window.__lhPy, stdout = capture(), stderr = capture();
  py.setStdout({ write: stdout.write });
  py.setStderr({ write: stderr.write });
  const json = py.globals.get("_lh_run")(code, mode, MAX_FIGURES, FIGURE_LIMIT);
  return { json, stdout: stdout.text(), stderr: stderr.text() };
};
</script>`;
}

// ─── Reading the page's answer (untrusted) ───────────────────────────────────

const Limit = Type.Union([Type.Number(), Type.Null()]);
const AxesInfo = Type.Object({
	title: Type.String(),
	xlabel: Type.String(),
	ylabel: Type.String(),
	xlim: Type.Array(Limit, { minItems: 2, maxItems: 2 }),
	ylim: Type.Array(Limit, { minItems: 2, maxItems: 2 }),
	xscale: Type.String(),
	yscale: Type.String(),
	legend: Type.Array(Type.String()),
	lines: Type.Number(),
	collections: Type.Number(),
	images: Type.Number(),
	patches: Type.Number(),
	texts: Type.Number(),
});
const FigureInfo = Type.Object({
	size: Type.Array(Limit, { minItems: 2, maxItems: 2 }),
	suptitle: Type.String(),
	axes: Type.Array(AxesInfo),
	data: Type.Optional(Type.String()),
	tooLarge: Type.Optional(Type.Number()),
	describeError: Type.Optional(Type.String()),
});
const RunInfo = Type.Object({
	error: Type.Union([Type.String(), Type.Null()]),
	figures: Type.Array(FigureInfo),
	notes: Type.Array(Type.Tuple([Type.String(), Type.Number()])),
});
const PageAnswer = Type.Object({ json: Type.String(), stdout: Type.String(), stderr: Type.String() });
type FigureInfo = Static<typeof FigureInfo>;

/** Keep the first and last halves of an over-long text. */
export function clip(text: string, limit: number): string {
	// The page already clips with a marker; leave room for it.
	if (text.length <= limit + 100) return text;
	const half = Math.floor(limit / 2);
	return `${text.slice(0, half)}\n… [${text.length - 2 * half} characters omitted] …\n${text.slice(-half)}`;
}

const quote = (text: string) => JSON.stringify(text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text);
const num = (value: number | null) => (value === null ? "?" : String(Number(value.toPrecision(4))));
const range = (pair: (number | null)[], scale: string) => `[${num(pair[0] ?? null)}, ${num(pair[1] ?? null)}]${scale === "linear" ? "" : ` ${scale.slice(0, TEXT_LIMIT)}`}`;

function describeAxes(axes: Static<typeof AxesInfo>, index: number): string {
	const parts = [
		axes.title && `title ${quote(axes.title)}`,
		`x${axes.xlabel ? ` ${quote(axes.xlabel)}` : ""} ${range(axes.xlim, axes.xscale)}`,
		`y${axes.ylabel ? ` ${quote(axes.ylabel)}` : ""} ${range(axes.ylim, axes.yscale)}`,
		axes.legend.length > 0 && `legend ${axes.legend.slice(0, NOTE_LIMIT).map(quote).join(", ")}${axes.legend.length > NOTE_LIMIT ? ", …" : ""}`,
		axes.lines + axes.collections + axes.images + axes.patches + axes.texts === 0
			? "EMPTY PLOT"
			: `${axes.lines} lines, ${axes.collections} collections, ${axes.images} images, ${axes.patches} patches`,
	];
	return `  Axes ${index + 1}: ${parts.filter(Boolean).join("; ")}`;
}

function describeFigure(figure: FigureInfo, index: number, mode: PythonMode): string[] {
	const size = figure.size[0] === null || figure.size[1] === null ? "" : ` (${num(figure.size[0]!)} × ${num(figure.size[1]!)} in)`;
	const head = `Figure ${index + 1}${size}${figure.suptitle ? `, suptitle ${quote(figure.suptitle)}` : ""}`;
	const lines = figure.axes.length === 0 ? [`${head}: EMPTY PLOT (no axes)`] : [`${head}:`, ...figure.axes.slice(0, NOTE_LIMIT).map(describeAxes)];
	if (figure.axes.length > NOTE_LIMIT) lines.push(`  … and ${figure.axes.length - NOTE_LIMIT} more axes`);
	if (figure.describeError) lines.push(`  (could not be described: ${figure.describeError.slice(0, TEXT_LIMIT)})`);
	if (figure.tooLarge !== undefined) lines.push(`  Not shown: the ${mode === "png" ? "PNG" : "SVG"} is ${(figure.tooLarge / 1e6).toFixed(1)} MB; the limit is ${(FIGURE_LIMIT / 1e6).toFixed(1)} MB.`);
	return lines;
}

/** The report text: each open figure and its axes, then the warnings. */
export function formatReport(figures: FigureInfo[], notes: [string, number][], mode: PythonMode): string {
	const lines = figures.flatMap((figure, index) => describeFigure(figure, index, mode));
	if (figures.length > MAX_FIGURES) lines.push(`${figures.length} figures are open; only the first ${MAX_FIGURES} were drawn.`);
	if (notes.length > 0) {
		lines.push("Warnings:");
		for (const [text, count] of notes.slice(0, NOTE_LIMIT)) lines.push(`  ${text.slice(0, 2 * TEXT_LIMIT)}${count > 1 ? ` (×${count})` : ""}`);
		if (notes.length > NOTE_LIMIT) lines.push(`  … and ${notes.length - NOTE_LIMIT} more`);
	}
	return clip(lines.join("\n"), STREAM_LIMIT);
}

function parseRun(json: string): Static<typeof RunInfo> | undefined {
	try {
		const parsed: unknown = JSON.parse(json);
		return Value.Check(RunInfo, parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Read `window.__lhRun`'s answer into a result: shape-checked and capped. */
export function readPageAnswer(raw: unknown, mode: PythonMode): PythonRunResult {
	const run = Value.Check(PageAnswer, raw) ? parseRun(raw.json) : undefined;
	if (!run || !Value.Check(PageAnswer, raw)) return failure("The Python sandbox returned a malformed result.");
	const figures: string[] = [];
	for (const figure of run.figures.slice(0, MAX_FIGURES)) {
		if (figure.data === undefined) continue;
		// The page checks this too, but page code is reachable from Python.
		const size = mode === "png" ? Math.floor((figure.data.length * 3) / 4) : figure.data.length;
		if (size > FIGURE_LIMIT) figure.tooLarge = size;
		else figures.push(figure.data);
	}
	let error = run.error ?? undefined;
	if (error === undefined && mode === "svg" && figures.length !== 1) error = "No SVG was returned; the report says why.";
	return {
		ok: error === undefined,
		stdout: clip(raw.stdout, STREAM_LIMIT),
		stderr: clip(raw.stderr, STREAM_LIMIT),
		figures: error === undefined ? figures : [],
		openFigures: run.figures.length,
		report: formatReport(run.figures, run.notes, mode),
		...(error === undefined ? {} : { error: clip(error, STREAM_LIMIT) }),
	};
}

export function failure(error: string, extra: Partial<PythonRunResult> = {}): PythonRunResult {
	return { ok: false, stdout: "", stderr: "", figures: [], report: "", error, ...extra };
}
