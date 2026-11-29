/**
 * The Python sandbox without a browser or Pyodide: the asset server, the
 * page's composition, reading its (untrusted) answer, the executor's deadline
 * and terminate logic on a fake page, and the pinned-runtime setup script.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { FONT_FILES, missingRuntime, vendorAssets } from "../src/agent/python/assets.ts";
import { EXECUTOR_CSP, FIGURE_LIMIT, MAX_FIGURES, PYODIDE_PACKAGES, PYTHON_PRELUDE, STREAM_LIMIT, clip, executorHtml, readPageAnswer } from "../src/agent/python/harness.ts";
import { runPythonOnPage } from "../src/agent/subagents/headless.ts";
import { PYODIDE_PACKAGES as SETUP_PACKAGES, wheelClosure } from "../scripts/setup-pyodide.mjs";

function tempDir(prefix: string) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root: string, relative: string, content: string | Buffer = "x") {
	fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
	fs.writeFileSync(path.join(root, relative), content);
}

describe("sandbox assets", () => {
	it("answers only files that exist, with their content type, CORS-free bodies in base64", () => {
		const vendor = tempDir("lh-vendor-");
		try {
			write(vendor, "pyodide/pyodide.mjs", "export {}");
			write(vendor, "pyodide/pyodide.asm.wasm", Buffer.from([0, 97, 115, 109]));
			write(vendor, "pyodide/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl", "wheel");
			write(vendor, "fonts/NotoSansSC-Regular.gb2312.otf", "font");
			write(vendor, "fonts/stray.otf", "not served");
			write(vendor, "THIRD-PARTY.md", "not served");
			const serve = vendorAssets(vendor);
			assert.deepEqual(serve("https://lh-assets.invalid/pyodide/pyodide.mjs"), { status: 200, contentType: "text/javascript", body: Buffer.from("export {}").toString("base64") });
			assert.equal(serve("https://lh-assets.invalid/pyodide/pyodide.asm.wasm")?.contentType, "application/wasm");
			assert.equal(serve("https://lh-assets.invalid/pyodide/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl")?.contentType, "application/zip");
			assert.equal(serve("https://lh-assets.invalid/fonts/NotoSansSC-Regular.gb2312.otf")?.contentType, "font/otf");
			for (const url of [
				"https://lh-assets.invalid/fonts/stray.otf",
				"https://lh-assets.invalid/fonts/NotoSansSC-Bold.gb2312.otf", // listed but absent: not read
				"https://lh-assets.invalid/pyodide/missing.whl",
				"https://lh-assets.invalid/pyodide/..%2fTHIRD-PARTY.md",
				"https://lh-assets.invalid/pyodide/../THIRD-PARTY.md",
				"https://lh-assets.invalid/THIRD-PARTY.md",
				"https://lh-assets.invalid/pyodide/sub/pyodide.mjs",
			]) {
				assert.equal(serve(url)?.status, 404, url);
			}
			for (const url of ["https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs", "http://lh-assets.invalid/pyodide/pyodide.mjs", "data:text/plain,x", "not a url"]) {
				assert.equal(serve(url), null, url);
			}
		} finally {
			fs.rmSync(vendor, { recursive: true, force: true });
		}
	});

	it("reads each file once and keeps it", () => {
		const vendor = tempDir("lh-vendor-");
		try {
			write(vendor, "pyodide/pyodide-lock.json", "{}");
			const serve = vendorAssets(vendor);
			const first = serve("https://lh-assets.invalid/pyodide/pyodide-lock.json");
			write(vendor, "pyodide/pyodide-lock.json", "changed");
			assert.deepEqual(serve("https://lh-assets.invalid/pyodide/pyodide-lock.json"), first);
		} finally {
			fs.rmSync(vendor, { recursive: true, force: true });
		}
	});

	it("says which runtime files are missing", () => {
		const vendor = tempDir("lh-vendor-");
		try {
			assert.match(missingRuntime(vendor) ?? "", /pyodide\/pyodide\.mjs.*pyodide-lock\.json.*NotoSansSC-Regular.*NotoSansSC-Bold.*npm run pyodide:setup/);
			for (const file of ["pyodide/pyodide.mjs", "pyodide/pyodide-lock.json", ...FONT_FILES.map((font) => `fonts/${font}`)]) write(vendor, file);
			assert.equal(missingRuntime(vendor), null);
		} finally {
			fs.rmSync(vendor, { recursive: true, force: true });
		}
	});
});

describe("sandbox page", () => {
	const html = executorHtml();
	const constants = JSON.parse(/const \{[^}]+\} = (\{.*\});\n/.exec(html)![1]!) as Record<string, unknown>;

	it("allows scripts and connections to the asset origin only, and no workers", () => {
		assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${EXECUTOR_CSP}">`));
		const directives = Object.fromEntries(EXECUTOR_CSP.split(";").map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
		assert.deepEqual(directives["default-src"], ["'none'"]);
		assert.deepEqual(directives["connect-src"], ["https://lh-assets.invalid"]);
		assert.deepEqual(directives["script-src"], ["'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'", "https://lh-assets.invalid"]);
		assert.equal(directives["worker-src"], undefined);
	});

	it("loads Pyodide and exactly the packages setup-pyodide fetches, from the asset origin only", () => {
		assert.deepEqual([...PYODIDE_PACKAGES], SETUP_PACKAGES);
		assert.deepEqual(constants.PACKAGES, SETUP_PACKAGES);
		assert.equal(constants.ORIGIN, "https://lh-assets.invalid");
		// indexURL and packageBaseUrl pinned: no jsDelivr fallback; failures surface.
		assert.match(html, /loadPyodide\(\{ indexURL: base, packageBaseUrl: base, env: \{ MPLBACKEND: "Agg" \}, stdin: \(\) => null,/);
		assert.match(html, /errorCallback: \(message\) => failures\.push\(message\)/);
		assert.doesNotMatch(html, /cdn\.jsdelivr|https:\/\/(?!lh-assets\.invalid)/);
		assert.deepEqual(constants.FONTS, [["NotoSansSC-Regular.gb2312.otf", "/fonts/NotoSansSC-Regular.otf"], ["NotoSansSC-Bold.gb2312.otf", "/fonts/NotoSansSC-Bold.otf"]]);
		assert.deepEqual([constants.MAX_FIGURES, constants.STREAM_LIMIT, constants.FIGURE_LIMIT], [MAX_FIGURES, STREAM_LIMIT, FIGURE_LIMIT]);
		assert.equal(constants.PRELUDE, PYTHON_PRELUDE);
		// Nothing in the embedded data can end the script element early.
		assert.equal(html.match(/<\/script>/g)?.length, 1);
	});

	it("presets the CJK font with the hardened recipe, never DejaVu first", () => {
		for (const line of [
			'for p in ("/fonts/NotoSansSC-Regular.otf", "/fonts/NotoSansSC-Bold.otf"): fm.fontManager.addfont(p)',
			"for params in (matplotlib.rcParams, matplotlib.rcParamsDefault, *matplotlib.style.library.values()):",
			"if key in params: params[key] = [FAM, *[f for f in params[key] if f != FAM]]",
			'matplotlib.rcParams["font.family"] = matplotlib.rcParamsDefault["font.family"] = [FAM, "DejaVu Sans"]',
			'fm.fontManager.defaultFamily["ttf"] = FAM',
		]) assert.ok(PYTHON_PRELUDE.includes(line), line);
		assert.doesNotMatch(PYTHON_PRELUDE, /\["DejaVu Sans", FAM/);
	});

	it("sets the figure defaults and keeps plt.show and Agg noise out of the output", () => {
		for (const line of [
			'params["figure.constrained_layout.use"] = True',
			'params["svg.fonttype"] = "path"',
			'params["svg.hashsalt"] = "learnharness"',
			"plt.show = lambda *args, **kwargs: None",
			'fig.savefig(out, format="svg", metadata={"Date": None})',
			'fig.savefig(out, format="png", dpi=144, facecolor="white")',
			'warnings.filterwarnings("ignore", message=r"The \\w+ parameter as float was deprecated")',
		]) assert.ok(PYTHON_PRELUDE.includes(line), line);
	});
});

function answer(run: Record<string, unknown>, streams: { stdout?: string; stderr?: string } = {}) {
	return { json: JSON.stringify({ error: null, figures: [], notes: [], ...run }), stdout: streams.stdout ?? "", stderr: streams.stderr ?? "" };
}

const axes = (extra: Record<string, unknown> = {}) => ({
	title: "", xlabel: "", ylabel: "", xlim: [0, 1], ylim: [0, 1], xscale: "linear", yscale: "linear", legend: [],
	lines: 0, collections: 0, images: 0, patches: 0, texts: 0, ...extra,
});

describe("reading the page's answer", () => {
	it("reports each figure's axes, legend, counts and empty plots, then the warnings", () => {
		const result = readPageAnswer(answer({
			figures: [
				{ size: [6.4, 4.8], suptitle: "总览", data: "iVBORw0KGgo=", axes: [
					axes({ title: "损失", xlabel: "迭代", ylabel: "loss", xlim: [0, 100], ylim: [0.01234567, 2.5], yscale: "log", legend: ["train", "val"], lines: 2 }),
					axes(),
				] },
				{ size: [3, 2], suptitle: "", data: "iVBORw0KGgo=", axes: [] },
			],
			notes: [["UserWarning: Glyph 21872 (\\N{CJK UNIFIED IDEOGRAPH-5570}) missing from font(s) Noto Sans SC, DejaVu Sans.", 3], ["matplotlib: findfont: Font family 'SimHei' not found.", 1]],
		}, { stdout: "42\n" }), "png");
		assert.equal(result.ok, true);
		assert.deepEqual(result.figures, ["iVBORw0KGgo=", "iVBORw0KGgo="]);
		assert.equal(result.stdout, "42\n");
		assert.equal(result.report, [
			'Figure 1 (6.4 × 4.8 in), suptitle "总览":',
			'  Axes 1: title "损失"; x "迭代" [0, 100]; y "loss" [0.01235, 2.5] log; legend "train", "val"; 2 lines, 0 collections, 0 images, 0 patches',
			"  Axes 2: x [0, 1]; y [0, 1]; EMPTY PLOT",
			"Figure 2 (3 × 2 in): EMPTY PLOT (no axes)",
			"Warnings:",
			"  UserWarning: Glyph 21872 (\\N{CJK UNIFIED IDEOGRAPH-5570}) missing from font(s) Noto Sans SC, DejaVu Sans. (×3)",
			"  matplotlib: findfont: Font family 'SimHei' not found.",
		].join("\n"));
		assert.equal(result.error, undefined);
	});

	it("draws at most four figures and says so", () => {
		const figure = { size: [6.4, 4.8], suptitle: "", axes: [axes({ lines: 1 })] };
		const result = readPageAnswer(answer({ figures: [...Array(4).fill({ ...figure, data: "AAAA" }), figure, figure] }), "png");
		assert.equal(result.figures.length, MAX_FIGURES);
		assert.match(result.report, /6 figures are open; only the first 4 were drawn\./);
	});

	it("drops an over-size image even when the page did not flag it", () => {
		const big = "A".repeat(Math.ceil((FIGURE_LIMIT * 4) / 3) + 8);
		const result = readPageAnswer(answer({ figures: [{ size: [6.4, 4.8], suptitle: "", axes: [axes({ lines: 1 })], data: big }, { size: [6.4, 4.8], suptitle: "", axes: [axes({ lines: 1 })], tooLarge: 2_500_000 }] }), "png");
		assert.equal(result.ok, true);
		assert.deepEqual(result.figures, []);
		assert.equal(result.openFigures, 2, "dropped, but still open");
		assert.equal(result.report.match(/Not shown: the PNG is/g)?.length, 2);
	});

	it("needs exactly one SVG in svg mode", () => {
		const figure = { size: [6.4, 4.8], suptitle: "", axes: [axes({ lines: 1 })], data: "<svg/>" };
		assert.deepEqual(readPageAnswer(answer({ figures: [figure] }), "svg").figures, ["<svg/>"]);
		const tooLarge = readPageAnswer(answer({ figures: [{ ...figure, data: undefined, tooLarge: 3_000_000 }] }), "svg");
		assert.equal(tooLarge.ok, false);
		assert.match(tooLarge.error!, /No SVG was returned/);
		assert.match(tooLarge.report, /Not shown: the SVG is 3\.0 MB/);
		const two = readPageAnswer(answer({ error: "svg mode needs exactly one open matplotlib figure; 2 are open.", figures: [figure, figure] }), "svg");
		assert.equal(two.ok, false);
		assert.deepEqual(two.figures, []);
	});

	it("returns no figures when the code failed, but keeps output and the report", () => {
		const result = readPageAnswer(answer({ error: "Traceback (most recent call last):\nZeroDivisionError: division by zero", figures: [{ size: [6.4, 4.8], suptitle: "", axes: [axes({ lines: 1 })], data: "AAAA" }] }, { stdout: "before\n" }), "png");
		assert.equal(result.ok, false);
		assert.deepEqual(result.figures, []);
		assert.equal(result.openFigures, 1);
		assert.equal(result.stdout, "before\n");
		assert.match(result.error!, /ZeroDivisionError/);
		assert.match(result.report, /1 lines/);
	});

	it("caps output and errors on this side too, keeping both ends", () => {
		const long = `${"a".repeat(20_000)}END`;
		const result = readPageAnswer(answer({ error: `Traceback\n${long}` }, { stdout: `START${long}`, stderr: long }), "png");
		for (const text of [result.stdout, result.stderr, result.error!]) {
			assert.ok(text.length < STREAM_LIMIT + 100, String(text.length));
			assert.match(text, /characters omitted/);
			assert.ok(text.endsWith("END"));
		}
		assert.ok(result.stdout.startsWith("START"));
		assert.equal(clip("short", STREAM_LIMIT), "short");
	});

	it("shows non-finite limits as unknown and clips long labels", () => {
		const result = readPageAnswer(answer({ figures: [{ size: [null, 4], suptitle: "", axes: [axes({ title: "t".repeat(500), xlim: [null, 1], lines: 1 })], data: "AAAA" }] }), "png");
		assert.match(result.report, /^Figure 1:\n  Axes 1: title "t{200}…"; x \[\?, 1\]/);
	});

	it("rejects malformed answers instead of trusting them", () => {
		for (const raw of [
			null,
			"text",
			{ json: "{", stdout: "", stderr: "" },
			{ json: JSON.stringify({ error: null, figures: [{ size: [1, 1], suptitle: "", axes: [{ title: 1 }] }], notes: [] }), stdout: "", stderr: "" },
			{ json: JSON.stringify({ error: null, figures: [], notes: [] }), stdout: 5, stderr: "" },
		]) {
			const result = readPageAnswer(raw, "png");
			assert.equal(result.ok, false);
			assert.match(result.error!, /malformed/);
			assert.equal(result.openFigures, undefined, "no answer, no count");
		}
	});
});

// ─── The executor on a fake page ─────────────────────────────────────────────

type Behaviour = unknown | "hang" | Error;

/** A page whose boot/run evaluations, terminate reply and crash are scripted. */
function sandboxPage(opts: { boot?: Behaviour; run?: Behaviour | ((page: EventEmitter) => Behaviour); terminate?: "reply" | "hang" } = {}) {
	const calls: string[] = [];
	const settle = (behaviour: Behaviour) => behaviour === "hang" ? new Promise(() => {})
		: behaviour instanceof Error ? Promise.reject(behaviour)
		: Promise.resolve(behaviour);
	const guard = Object.assign(new EventEmitter(), {
		send: async (method: string) => {
			calls.push(`guard ${method}`);
			if (method === "Target.getTargets") return { targetInfos: [{ targetId: "MAIN", type: "page" }] };
		},
		detach: async () => { calls.push("guard detach"); },
	});
	const page = Object.assign(new EventEmitter(), {
		html: "",
		createCDPSession: async () => {
			calls.push("control attach");
			return {
				send: (method: string) => {
					calls.push(`control ${method}`);
					return opts.terminate === "hang" ? new Promise(() => {}) : Promise.resolve({});
				},
				detach: async () => { calls.push("control detach"); },
			};
		},
		browser: () => ({ target: () => ({ createCDPSession: async () => guard }) }),
		goto: async (url: string) => { calls.push(`goto ${url}`); return null; },
		setContent: async (html: string) => { calls.push("setContent"); page.html = html; },
		evaluate: (expression: unknown, ...args: unknown[]) => {
			if (expression === "window.__lhBoot") {
				calls.push("boot");
				return settle(opts.boot ?? { readyMs: 1 });
			}
			calls.push(`run ${JSON.stringify(args)}`);
			const run = opts.run ?? answer({}, { stdout: "ok\n" });
			return settle(typeof run === "function" ? run(page) : run);
		},
	});
	return { page: page as unknown as Parameters<typeof runPythonOnPage>[0], emitter: page, calls };
}

const noAssets = () => null;
const inMs = (ms: number) => Date.now() + ms;

describe("runPythonOnPage", () => {
	it("attaches its control session before loading, then terminates and retires after the run", async () => {
		const fake = sandboxPage();
		const result = await runPythonOnPage(fake.page, { code: "print('ok')", mode: "png", deadlineAt: inMs(5_000) }, noAssets);
		assert.equal(result.ok, true);
		assert.equal(result.stdout, "ok\n");
		assert.equal(result.openFigures, 0, "the count reaches the tool");
		assert.deepEqual(fake.calls, [
			"control attach",
			"guard Target.getTargets", "guard Fetch.enable", "goto about:blank", "setContent",
			"boot", 'run ["print(\'ok\')","png"]',
			"control Runtime.terminateExecution",
			"goto about:blank", "guard Fetch.disable", "guard detach",
			"control detach",
		]);
		assert.ok(fake.emitter.listenerCount("dialog") === 0 && fake.emitter.listenerCount("error") === 0, "no listeners survive");
	});

	it("passes the code as data, never as part of the page source", async () => {
		const fake = sandboxPage();
		const code = "print('</script><script>alert(1)</script>')";
		await runPythonOnPage(fake.page, { code, mode: "svg", deadlineAt: inMs(5_000) }, noAssets);
		assert.ok(!fake.calls.find((call) => call === "setContent")!.includes(code));
		assert.ok(fake.calls.includes(`run ${JSON.stringify([code, "svg"])}`));
		assert.ok(!(fake.page as unknown as { html: string }).html.includes("alert(1)"));
	});

	it("stops a runaway at the deadline: terminate, retire, timedOut — without awaiting the evaluate", async () => {
		const fake = sandboxPage({ run: "hang" });
		const started = Date.now();
		const result = await runPythonOnPage(fake.page, { code: "while True: pass", mode: "png", deadlineAt: inMs(150) }, noAssets);
		assert.ok(Date.now() - started < 1_000);
		assert.equal(result.ok, false);
		assert.equal(result.timedOut, true);
		assert.match(result.error!, /^Time limit reached; Python was stopped\.$/);
		const terminate = fake.calls.indexOf("control Runtime.terminateExecution");
		assert.ok(terminate > 0 && terminate < fake.calls.lastIndexOf("goto about:blank"), fake.calls.join(" → "));
	});

	it("gives up on the page when terminate goes unanswered, so the helper is killed", async () => {
		const fake = sandboxPage({ run: "hang", terminate: "hang" });
		const started = Date.now();
		await assert.rejects(
			runPythonOnPage(fake.page, { code: "x", mode: "png", deadlineAt: inMs(100) }, noAssets),
			(error: Error & { result?: { timedOut?: boolean } }) => /Could not retire/.test(error.message) && error.result?.timedOut === true,
		);
		assert.ok(Date.now() - started < 1_000);
		// No 5 s retirement attempt on a page that cannot answer.
		assert.equal(fake.calls.filter((call) => call === "goto about:blank").length, 1);
		assert.ok(!fake.calls.includes("guard Fetch.disable"));
	});

	it("races a renderer crash, skips terminate and retires onto a fresh renderer", async () => {
		const fake = sandboxPage({ run: (page: EventEmitter) => { setTimeout(() => page.emit("error", new Error("Page crashed!")), 20); return "hang"; } });
		const result = await runPythonOnPage(fake.page, { code: "x", mode: "png", deadlineAt: inMs(5_000) }, noAssets);
		assert.match(result.error!, /crashed/);
		assert.equal(result.timedOut, undefined);
		assert.equal(result.unavailable, undefined, "the code may have run it out of memory");
		assert.ok(!fake.calls.includes("control Runtime.terminateExecution"));
		assert.deepEqual(fake.calls.slice(-4), ["goto about:blank", "guard Fetch.disable", "guard detach", "control detach"]);
	});

	it("dismisses dialogs while the code runs", async () => {
		const dismissed: string[] = [];
		const fake = sandboxPage({ run: (page: EventEmitter) => { page.emit("dialog", { dismiss: async () => { dismissed.push("alert"); } }); return answer({}); } });
		await runPythonOnPage(fake.page, { code: "x", mode: "png", deadlineAt: inMs(5_000) }, noAssets);
		assert.deepEqual(dismissed, ["alert"]);
	});

	it("reports a failed boot, and a deadline that passes while Python starts", async () => {
		const failed = await runPythonOnPage(sandboxPage({ boot: new Error("could not load numpy: fetch failed") }).page, { code: "x", mode: "png", deadlineAt: inMs(5_000) }, noAssets);
		assert.match(failed.error!, /^Python could not start: could not load numpy/);
		assert.equal(failed.timedOut, undefined);
		// The sandbox failed, not the code: the visual maker words this itself (owner, 2026-11-28).
		assert.equal(failed.unavailable, true);
		const slow = await runPythonOnPage(sandboxPage({ boot: "hang" }).page, { code: "x", mode: "png", deadlineAt: inMs(100) }, noAssets);
		assert.equal(slow.timedOut, true);
		assert.match(slow.error!, /while Python was starting/);
		assert.equal(slow.unavailable, undefined, "a spent deadline is the time limit");
	});

	it("returns at once when the deadline passed in the queue", async () => {
		const fake = sandboxPage();
		const result = await runPythonOnPage(fake.page, { code: "x", mode: "png", deadlineAt: Date.now() - 1 }, noAssets);
		assert.equal(result.timedOut, true);
		assert.deepEqual(fake.calls, []);
	});

	it("stops and rejects when the caller aborts", async () => {
		const fake = sandboxPage({ run: "hang" });
		const controller = new AbortController();
		setTimeout(() => controller.abort(new Error("turn aborted")), 50);
		await assert.rejects(runPythonOnPage(fake.page, { code: "x", mode: "png", deadlineAt: inMs(5_000), signal: controller.signal }, noAssets), /turn aborted/);
		assert.ok(fake.calls.includes("control Runtime.terminateExecution"));
		assert.ok(fake.calls.includes("guard Fetch.disable"));
	});
});

// ─── setup-pyodide.mjs ───────────────────────────────────────────────────────

describe("setup-pyodide", () => {
	const lock = { packages: {
		numpy: { file_name: "numpy.whl", sha256: "n", depends: [] },
		matplotlib: { file_name: "matplotlib.whl", sha256: "m", depends: ["numpy", "Pillow", "python-dateutil"] },
		pillow: { file_name: "pillow.whl", sha256: "p", depends: [] },
		"python-dateutil": { file_name: "dateutil.whl", sha256: "d", depends: ["six"] },
		six: { file_name: "six.whl", sha256: "s", depends: [] },
		sympy: { file_name: "sympy.whl", sha256: "y", depends: ["mpmath"] },
		mpmath: { file_name: "mpmath.whl", sha256: "a", depends: [] },
		scipy: { file_name: "scipy.whl", sha256: "x", depends: ["numpy"] },
	} };

	it("takes the dependency closure of numpy, matplotlib and sympy from the lock", () => {
		assert.deepEqual(wheelClosure(lock), { "numpy.whl": "n", "matplotlib.whl": "m", "pillow.whl": "p", "dateutil.whl": "d", "six.whl": "s", "sympy.whl": "y", "mpmath.whl": "a" });
		assert.throws(() => wheelClosure(lock, ["torch"]), /no package "torch"/);
	});

	it("is what dev and build run first", () => {
		const { scripts } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
		assert.equal(scripts["pyodide:setup"], "node scripts/setup-pyodide.mjs");
		for (const command of ["dev", "build"]) assert.match(scripts[command]!, /^npm run pyodide:setup && /);
	});

	it("fails loudly on a file that does not match its pinned hash, and writes nothing", () => {
		// Real path: the script runs only when argv[1] is its own (resolved) path.
		const root = fs.realpathSync(tempDir("lh-pyodide-setup-"));
		try {
			write(root, "scripts/setup-pyodide.mjs", fs.readFileSync(new URL("../scripts/setup-pyodide.mjs", import.meta.url)));
			write(root, "from/pyodide-lock.json", JSON.stringify(lock));
			const result = spawnSync(process.execPath, [path.join(root, "scripts", "setup-pyodide.mjs"), "--from", path.join(root, "from")], { encoding: "utf8", timeout: 20_000 });
			assert.equal(result.status, 1);
			assert.match(result.stderr, /FAILED: sha256 mismatch for pyodide-lock\.json from .*from: expected 5dc2fc11/);
			assert.deepEqual(fs.readdirSync(path.join(root, "vendor", "pyodide")), []);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
