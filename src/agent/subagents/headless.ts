import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { standardFontsDir } from "./pdf-ops";
import { svgImageSource } from "../../../lib/svg-image-source";
import { missingRuntime, productionVendor, type AssetReply, type AssetServer } from "../python/assets";
import { executorHtml, failure, readPageAnswer, type PythonMode, type PythonRunResult } from "../python/harness";

/**
 * Verification engines for sub-agents: demos use the app's own Electron
 * browser-service via puppeteer-core, with system Chrome as fallback.
 * Python runs only in that helper (Pyodide in a sandboxed page, never in
 * system Chrome, which the fallback launches with --no-sandbox).
 * SVGs use only resvg; PDFs use pdfjs + Skia (no browser).
 * No extra Chromium is shipped or downloaded.
 *
 * Chrome fallback resolution: CHROME_PATH first, then common macOS,
 * Windows and Linux install paths. `available()` is a cheap executable
 * check; the helper must still prove it can launch/connect at job time.
 *
 * Test seam: `headlessOverride.current` replaces the whole API (tests inject
 * a fake; nothing here touches a real browser). Builders call `getHeadless()`.
 */

export interface DemoRunResult {
	/** console.error / console messages of type "error". */
	consoleErrors: string[];
	/** Uncaught exceptions (window.onerror / unhandled rejections). */
	pageErrors: string[];
	/** Network requests that failed (CDN scripts that didn't load, …). */
	failedRequests: string[];
	/** Value of the optional probe expression, when requested and successful. */
	probeResult?: unknown;
	/** True when nothing above recorded anything. */
	ok: boolean;
}

export interface RunDemoOptions {
	/** How long to let the page settle (animations, async CDN loads) — default 2s. */
	settleMs?: number;
	/** Optional JS expression evaluated in the page after settling; its value
	 * is returned to the builder so it can assert on internal state. */
	probe?: string;
}

export interface RenderSvgOptions {
	/** Annotation images keep strict native input: skip ordinary figure display repairs. */
	nativeOnly?: boolean;
	/** Viewport size — defaults to the SVG's width/height attrs, else 900×700. */
	width?: number;
	height?: number;
}

export interface RenderPdfOptions {
	/** Render DPI — 72 is 100% zoom; the skill's guidance is 100/150/200.
	 *  With fitLongSide it is the ceiling instead. */
	dpi?: number;
	/** Rasterize only this part of the page (fractions of the page as
	 *  displayed, after rotation, from the top-left corner). */
	crop?: PdfCrop;
	/** Scale so the rendered region's longer side is about this many pixels,
	 *  never above dpi. */
	fitLongSide?: number;
}

export interface PdfCrop {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface RenderedPdfPage {
	page: number;
	png: Buffer;
}

export interface PythonRequest {
	code: string;
	/** png: every open figure as PNG; svg: exactly one open figure as SVG. */
	mode: PythonMode;
	/** The whole budget, including the wait for the helper page. Default 20 s. */
	deadlineMs?: number;
	signal?: AbortSignal;
}

export interface HeadlessApi {
	/** True when a browser helper or Chrome is resolvable (cheap, no launch). */
	available(): boolean;
	/** Why not — for error messages. */
	unavailableReason(): string | null;
	/** Execute HTML in a browser, capture errors, optionally probe. */
	runDemo(html: string, opts?: RunDemoOptions): Promise<DemoRunResult>;
	/** Run Python in the helper's sandbox page. Never throws for a Python
	 * failure or an unavailable sandbox; rejects only when `signal` aborts. */
	runPython(request: PythonRequest): Promise<PythonRunResult>;
	/** Why Python cannot run at all — its runtime files are missing — or null.
	 * Cheap, no launch; a failing helper shows only when a call runs. */
	pythonUnavailableReason(): string | null;
	/** Rasterize an SVG to a PNG buffer (for verify-by-looking). */
	renderSvg(svg: string, opts?: RenderSvgOptions): Promise<Buffer>;
	/** Render PDF pages to PNGs natively (pdfjs + Skia) for the pdf-reader. */
	renderPdfPages(pdfPath: string, pages: number[], opts?: RenderPdfOptions): Promise<RenderedPdfPage[]>;
}

/** Test seam — undefined in production. */
export const headlessOverride: { current?: HeadlessApi } = {};

export function getHeadless(): HeadlessApi {
	return headlessOverride.current ?? realHeadless;
}

// ─── Chrome resolution ───────────────────────────────────────────────────────

const CHROME_CANDIDATES = [
	...(process.platform === "win32" ? [
		path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
		path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
		...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")] : []),
	] : []),
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
];

export function resolveChromeExecutablePath(): string | null {
	const candidates = [process.env.CHROME_PATH, ...CHROME_CANDIDATES].filter(
		(p): p is string => typeof p === "string" && p.length > 0,
	);
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate)) return candidate;
		} catch {
			/* not readable — try the next */
		}
	}
	return null;
}

const NO_CHROME_MESSAGE =
	"No render engine available: the app's own browser helper failed to start and no system Chrome/Chromium was found. " +
	"Install Google Chrome or set CHROME_PATH to a Chrome executable. " +
	"(Verification is mandatory — demos are never delivered untested.)";

// ─── The app's own Chromium as a browser service (Wave E stage 3) ────────────
// Demos execute JS and need a browser. PRIMARY: this very app's binary
// spawned with --browser-service (main.cjs boots a hidden window with a CDP
// port and prints "BROWSER_SERVICE_CDP <port>"). FALLBACK: system Chrome.
// A Node IPC channel owns its lifetime: parent death/disconnect quits the
// helper on every OS (Windows Electron stdin is synthetic EOF). No orphans.
// PDFs and SVGs never come here (native now).

/** Handshake line parser (pure; exported for tests). */
export function parseBrowserServiceLine(line: string): number | null {
	const m = line.match(/^BROWSER_SERVICE_CDP (\d+)$/);
	if (!m) return null;
	const port = Number(m[1]);
	return port >= 1 && port <= 65535 ? port : null;
}

/** Spawn env sanitizer (pure; exported for tests): the helper must run as a
 *  FULL Electron app — ELECTRON_RUN_AS_NODE must not leak — and must not
 *  inherit the dev-shell userData redirect. */
export function browserServiceSpawnEnv(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = { ...env };
	delete out.ELECTRON_RUN_AS_NODE;
	delete out.LH_DEV_URL;
	// The artifact renderer is not an authorized app API client.
	delete out.LH_DESKTOP_API_SECRET;
	delete out.LH_DESKTOP_SERVER;
	return out;
}

/** The helper binary: inside the packaged app the server runs under
 *  ELECTRON_RUN_AS_NODE so process.execPath IS the app binary; in dev
 *  (plain node) the electron package resolves to the dev binary path. */
export function browserServiceBinary(): string | null {
	if (process.versions.electron) return process.execPath;
	try {
		const req = createRequire(import.meta.url);
		const p = req("electron") as unknown as string;
		return typeof p === "string" && p.length > 0 ? p : null;
	} catch {
		return null;
	}
}

const BROWSER_SERVICE_TIMEOUT_MS = 15_000;
let browserServiceProc: import("node:child_process").ChildProcess | null = null;

type ConnectedBrowserService = {
	browser: import("puppeteer-core").Browser;
	proc: import("node:child_process").ChildProcess;
};

async function connectBrowserService(): Promise<ConnectedBrowserService | null> {
	const puppeteer = (await import("puppeteer-core")).default;
	const { spawn } = await import("node:child_process");
	let port: number | null = null;
	let proc = browserServiceProc;

	if (proc && proc.exitCode === null) {
		// Helper alive from a previous run — reuse its endpoint.
		port = (proc as { __cdpPort?: number }).__cdpPort ?? null;
	}
	if (port === null) {
		const binary = browserServiceBinary();
		if (!binary) return null;
		// Packaged: execPath runs the bundled app (flag reaches main.cjs).
		// Dev: the bare electron binary needs the repo root as the app arg —
		// flagless it would open Electron's default app instead of our shell.
		const appArgs = process.versions.electron ? ["--browser-service"] : [
			// src/agent/subagents → repo root
			path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
			"--browser-service",
		];
		proc = spawn(binary, appArgs, {
			// Cast: the sanitizer is pure over a loose record; NODE_ENV is
			// always present in a real process.env.
			env: browserServiceSpawnEnv(process.env) as NodeJS.ProcessEnv,
			stdio: ["ignore", "pipe", "pipe", "ipc"] as const,
		});
		browserServiceProc = proc;
		const startingProc = proc;
		port = await new Promise<number | null>((resolve) => {
			let buf = "";
			const timer = setTimeout(() => {
				startingProc.kill();
				resolve(null);
			}, BROWSER_SERVICE_TIMEOUT_MS);
			const onData = (chunk: Buffer) => {
				buf += chunk.toString("utf8");
				const line = buf.split("\n").find((l) => parseBrowserServiceLine(l) !== null);
				if (line !== undefined) {
					clearTimeout(timer);
					resolve(parseBrowserServiceLine(line));
				}
			};
			startingProc.stdout!.on("data", onData);
			startingProc.once("exit", () => {
				clearTimeout(timer);
				resolve(null);
			});
		});
		if (port === null) {
			browserServiceProc = null;
			return null;
		}
		(proc as { __cdpPort?: number }).__cdpPort = port;
	}

	if (!proc) return null;
	try {
		const version = await fetch(`http://127.0.0.1:${port}/json/version`);
		const info = (await version.json()) as { webSocketDebuggerUrl?: string };
		if (!info.webSocketDebuggerUrl) return null;
		// connect ≠ launch: onHelperPage disconnects after each job — the
		// helper stays resident for the next job (IPC-owned lifetime).
		const browser = await puppeteer.connect({
			browserWSEndpoint: info.webSocketDebuggerUrl,
			defaultViewport: null,
			// Every CDP call on the helper is bounded (the default is 180 s).
			protocolTimeout: 60_000,
		});
		return { browser, proc };
	} catch {
		return null;
	}
}

/** Serialize acquisition, page use and invalidation together: the helper owns
 * ONE page target. Queued jobs must acquire after the previous job retires or
 * discards its helper, never capture a Browser while a handshake is pending. */
let helperPageChain: Promise<unknown> = Promise.resolve();

/** Run `fn` on the helper's page after every job queued before it. Null when
 * the helper is unavailable, or when `wanted()` is false by the job's turn. */
function onHelperPage<T>(
	fn: (page: import("puppeteer-core").Page) => Promise<T>,
	wanted: () => boolean = () => true,
): Promise<{ value: T } | null> {
	const run = async (): Promise<{ value: T } | null> => {
		if (!wanted()) return null;
		const helper = await connectBrowserService();
		if (!helper) return null;
		const pages = await helper.browser.pages();
		const page = pages.find((p) => p.target().type() === "page");
		if (!page) throw new Error("browser service: no page target");
		let killed = false;
		try {
			return { value: await fn(page) };
		} catch (error) {
			if (error instanceof IsolatedPageCleanupError) {
				// A failed retirement must never leave a live untrusted document
				// on the shared target. The next job starts a fresh owned helper.
				helper.proc.kill();
				killed = true;
				if (browserServiceProc === helper.proc) browserServiceProc = null;
			}
			throw error;
		} finally {
			// Drop all page state (JS heap, listeners) between jobs.
			await page.goto("about:blank").catch(() => {});
			// Disconnect, never close: the helper stays resident and the next job
			// connects anew. A connection left open keeps receiving every later
			// job's page events, so each one ran slower than the last. Not after
			// a kill: disconnecting would detach the guard the unretired document
			// must keep until the helper has exited (which closes the connection).
			if (!killed) {
				try {
					await helper.browser.disconnect();
				} catch {
					// The connection already closed.
				}
			}
		}
	};
	const next = helperPageChain.then(run, run);
	helperPageChain = next.catch(() => {});
	return next;
}

async function withBrowserPage<T>(fn: (page: import("puppeteer-core").Page) => Promise<T>): Promise<T> {
	// Helper first (owner ruling 2026-10-10: the app's own Chromium primary,
	// system Chrome fallback) — deterministic across users, zero install.
	const result = await onHelperPage(fn);
	if (result) return result.value;

	// Chrome fallback: per-job launch, close on the way out (old semantics).
	const puppeteer = (await import("puppeteer-core")).default;
	const executablePath = resolveChromeExecutablePath();
	const browser = await puppeteer.launch({
		headless: true,
		// Explicit path when we found one; otherwise let puppeteer resolve the
		// system Chrome install itself via the "chrome" channel.
		...(executablePath ? { executablePath } : { channel: "chrome" as const }),
		args: ["--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage"],
	});
	try {
		const page = await browser.newPage();
		return await fn(page);
	} finally {
		await browser.close().catch(() => {});
	}
}

// ─── Isolated page loading ───────────────────────────────────────────────────
// Demo HTML is model output, so it is untrusted.
// They load in memory on about:blank, which gives the document an opaque
// origin like the learner's sandboxed iframe. A file:// document could read
// any local file. As a second layer, requests for any other scheme (file:
// included) are aborted while the page is loaded.

const ISOLATED_PAGE_SCHEMES = new Set(["http:", "https:", "data:", "blob:", "about:"]);

/** Request filter for isolated pages (pure; exported for tests). */
export function isIsolatedPageRequestAllowed(url: string): boolean {
	try {
		return ISOLATED_PAGE_SCHEMES.has(new URL(url).protocol);
	} catch {
		return false;
	}
}

type IsolatedPage = Pick<import("puppeteer-core").Page, "goto" | "setContent" | "browser">;

class IsolatedPageCleanupError extends Error {}

/** The fields of a Fetch.requestPaused event the guard decides on. */
export interface PausedRequest {
	request: { url: string };
	resourceType?: string;
	frameId?: string;
}

export type GuardDecision =
	| { action: "continue" }
	| { action: "fail"; reason: "AccessDenied" | "Aborted" }
	| { action: "fulfill"; reply: AssetReply };

/** What the guard does with one paused request (pure; exported for tests).
 * `topFrames` holds the page targets' ids, which are their main frames' ids.
 * With `assets` (the Python page) only the asset origin is answered. */
export function guardDecision(event: PausedRequest, topFrames: ReadonlySet<string>, assets?: AssetServer): GuardDecision {
	// A page may not navigate itself away from about:blank: a real origin is a
	// secure context with storage in the helper profile. The harness's own
	// about:blank steps never reach the network, and iframes may navigate.
	// Aborted cancels quietly; any other error commits an error page instead.
	if (event.resourceType === "Document" && event.frameId !== undefined && topFrames.has(event.frameId)) {
		return { action: "fail", reason: "Aborted" };
	}
	if (assets) {
		const reply = assets(event.request.url);
		return reply ? { action: "fulfill", reply } : { action: "fail", reason: "AccessDenied" };
	}
	return isIsolatedPageRequestAllowed(event.request.url) ? { action: "continue" } : { action: "fail", reason: "AccessDenied" };
}

/** Load untrusted markup in memory with the request filter on. Cleanup first
 * retires the document under that same guard, then disables interception.
 * If retirement fails, leave the guard installed and discard the helper.
 * The guard is raw CDP Fetch on one browser-level session, which also pauses
 * the page's worker and out-of-process iframe requests and answers each on
 * that same session. puppeteer-core 25.8's page interception sends a worker
 * request's answer to the worker's session, which has no Fetch domain, so
 * worker fetches and imports stalled without any error.
 * With `assets`, asset-origin requests are answered from memory and every
 * other request fails (the Python page has no network at all). */
export async function loadIsolatedPage(page: IsolatedPage, html: string, assets?: AssetServer): Promise<() => Promise<void>> {
	const guard = await page.browser().target().createCDPSession();
	let topFrames: ReadonlySet<string> = new Set();
	guard.on("Fetch.requestPaused", (event) => {
		const { requestId } = event;
		let decision: GuardDecision;
		try {
			decision = guardDecision(event, topFrames, assets);
		} catch {
			decision = { action: "fail", reason: "AccessDenied" }; // e.g. an asset file vanished
		}
		const sent = decision.action === "continue" ? guard.send("Fetch.continueRequest", { requestId })
			: decision.action === "fail" ? guard.send("Fetch.failRequest", { requestId, errorReason: decision.reason })
			: guard.send("Fetch.fulfillRequest", {
				requestId,
				responseCode: decision.reply.status,
				// The page's origin is opaque: without ACAO, import and fetch fail.
				responseHeaders: [{ name: "Content-Type", value: decision.reply.contentType }, { name: "Access-Control-Allow-Origin", value: "*" }],
				body: decision.reply.body,
			});
		void sent.catch(() => {});
	});
	let retirement: Promise<void> | undefined;
	const cleanup = () => retirement ??= (async () => {
		try {
			await page.goto("about:blank", { timeout: 5_000 });
			await guard.send("Fetch.disable");
			await guard.detach();
		} catch (error) {
			throw new IsolatedPageCleanupError("Could not retire the untrusted browser document", { cause: error });
		}
	})();
	try {
		const { targetInfos } = await guard.send("Target.getTargets");
		topFrames = new Set(targetInfos.filter((target) => target.type === "page").map((target) => target.targetId));
		await guard.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
		// setContent keeps the current document and origin, and a document
		// committed before Fetch.enable is not paused by a browser-level guard.
		// Always commit a fresh about:blank under the guard first.
		await page.goto("about:blank", { timeout: 5_000 });
		await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
		return cleanup;
	} catch (err) {
		await cleanup();
		throw err;
	}
}

// ─── Demo execution ──────────────────────────────────────────────────────────

async function runDemo(html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
	return withBrowserPage(page => runDemoOnPage(page, html, opts));
}

/** Production execution on an owned page; the packaged gate uses this same
 * function with its explicitly scratch-profiled helper target. */
export async function runDemoOnPage(page: import("puppeteer-core").Page, html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
	const settleMs = opts.settleMs ?? 2000;
	const consoleErrors: string[] = [];
	const pageErrors: string[] = [];
	const failedRequests: string[] = [];
	let probeResult: unknown;
	let probed = false;

	const onConsole = (msg: import("puppeteer-core").ConsoleMessage) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	};
	const onError = (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err));
	const onFailed = (req: import("puppeteer-core").HTTPRequest) => failedRequests.push(`${req.url()} (${req.failure()?.errorText ?? "failed"})`);
	page.on("console", onConsole);
	page.on("pageerror", onError);
	page.on("requestfailed", onFailed);
	try {
		let cleanup: (() => Promise<void>) | undefined;
		try {
			cleanup = await loadIsolatedPage(page, html);
			await new Promise((resolve) => setTimeout(resolve, settleMs));
			if (opts.probe) {
				try {
					probeResult = await page.evaluate(opts.probe);
				} catch (err) {
					pageErrors.push(`probe failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				probed = true;
			}
		} catch (err) {
			if (err instanceof IsolatedPageCleanupError) throw err;
			pageErrors.push(err instanceof Error ? err.message : String(err));
		} finally {
			await cleanup?.();
		}
	} finally {
		page.off("console", onConsole);
		page.off("pageerror", onError);
		page.off("requestfailed", onFailed);
	}

	return {
		consoleErrors,
		pageErrors,
		failedRequests,
		...(probed ? { probeResult } : {}),
		ok: consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0,
	};
}

// ─── Python sandbox (design P) ───────────────────────────────────────────────
// Pyodide runs on the helper page's main thread, in a fresh document per call,
// queued with demo verification. At the deadline Runtime.terminateExecution
// stops the code in place; it is sent on a CDP session attached while the page
// was idle, because a session attached during a busy loop gets no reply. If even
// that goes unanswered (the main thread is blocked natively), the helper is
// killed and the next job spawns a new one.

const PYTHON_DEADLINE_MS = 20_000;
const PYTHON_BOOT_MS = 15_000;
const TERMINATE_REPLY_MS = 250;

export interface PythonPageRequest {
	code: string;
	mode: PythonMode;
	/** Absolute (Date.now()) time by which the call must have returned. */
	deadlineAt: number;
	signal?: AbortSignal;
}

/** The page could not be retired after a Python run: the helper is discarded,
 * and the result computed before that is kept. */
class PythonCleanupError extends IsolatedPageCleanupError {
	constructor(readonly result: PythonRunResult, options?: ErrorOptions) {
		super("Could not retire the Python sandbox document", options);
	}
}

type Stop = "deadline" | "crash" | "abort";

/** Settle with the work, or stop at the deadline, a renderer crash or an
 * abort. A stopped `work` is never awaited: after a terminate or a crash its
 * evaluate never settles. */
async function raceWork<T>(work: Promise<T>, until: number, signal?: AbortSignal, crashed?: Promise<void>): Promise<{ value: T } | { error: unknown } | { stop: Stop }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			work.then((value) => ({ value }), (error: unknown) => ({ error })),
			...(crashed ? [crashed.then(() => ({ stop: "crash" as const }))] : []),
			new Promise<{ stop: Stop }>((resolve) => {
				timer = setTimeout(() => resolve({ stop: "deadline" }), Math.max(0, until - Date.now()));
				onAbort = () => resolve({ stop: "abort" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type PageRunner = { __lhRun(code: string, mode: PythonMode): Promise<unknown> };

/** One call on an owned page. Production queues it behind demos; the packaged
 * gate runs it on its own scratch-profiled helper, with the payload's assets. */
export async function runPythonOnPage(page: import("puppeteer-core").Page, request: PythonPageRequest, assets: AssetServer): Promise<PythonRunResult> {
	const { code, mode, deadlineAt, signal } = request;
	if (Date.now() >= deadlineAt) return failure("Time limit reached while waiting for the Python sandbox.", { timedOut: true });
	// Attached while the page is idle, so a terminate can always be delivered.
	const control = await page.createCDPSession();
	const dismiss = (dialog: import("puppeteer-core").Dialog) => void dialog.dismiss().catch(() => {});
	let crashed = false;
	let onCrash!: () => void;
	const crash = new Promise<void>((resolve) => {
		onCrash = () => {
			crashed = true;
			resolve();
		};
	});
	let aborted = false;
	const stopped = (why: Stop, phase: "boot" | "run"): PythonRunResult => {
		if (why === "crash") return failure("The Python sandbox crashed (it may have run out of memory).");
		if (why === "abort") {
			aborted = true;
			return failure("The Python call was cancelled.");
		}
		if (phase === "boot" && Date.now() < deadlineAt) return failure(`Python did not start within ${PYTHON_BOOT_MS / 1000} s.`, { unavailable: true });
		return failure(`Time limit reached${phase === "boot" ? " while Python was starting" : ""}; Python was stopped.`, { timedOut: true });
	};
	// Dialogs stay dismissed until the document is retired: a timer the code
	// left behind could otherwise block the page in alert() before terminate.
	page.on("dialog", dismiss);
	page.on("error", onCrash);
	try {
		let result: PythonRunResult;
		let cleanup: (() => Promise<void>) | undefined;
		try {
			cleanup = await loadIsolatedPage(page, executorHtml(), assets);
			const boot = await raceWork(page.evaluate("window.__lhBoot"), Math.min(deadlineAt, Date.now() + PYTHON_BOOT_MS), signal, crash);
			if ("value" in boot) {
				const run = await raceWork(page.evaluate((source, format) => (window as unknown as PageRunner).__lhRun(source, format), code, mode), deadlineAt, signal, crash);
				result = "value" in run ? readPageAnswer(run.value, mode)
					: "error" in run ? failure(`The Python sandbox failed: ${errorText(run.error)}`, { unavailable: true })
					: stopped(run.stop, "run");
			} else result = "error" in boot ? failure(`Python could not start: ${errorText(boot.error)}`, { unavailable: true }) : stopped(boot.stop, "boot");
		} catch (error) {
			if (error instanceof IsolatedPageCleanupError) throw error;
			result = failure(`The Python sandbox failed: ${errorText(error)}`, { unavailable: true });
		}
		// Always terminate, then retire. Terminating an idle page is harmless,
		// and it stops timers the code left behind, which would fail retirement.
		const answered = crashed || await Promise.race([
			control.send("Runtime.terminateExecution").then(() => true, () => true),
			sleep(TERMINATE_REPLY_MS).then(() => false),
		]);
		if (!answered) throw new PythonCleanupError(result);
		try {
			await cleanup?.();
		} catch (error) {
			throw new PythonCleanupError(result, { cause: error });
		}
		await control.detach().catch(() => {});
		if (aborted) throw signal?.reason ?? new Error("The Python call was cancelled.");
		return result;
	} finally {
		page.off("dialog", dismiss);
		page.off("error", onCrash);
	}
}

async function runPython({ code, mode, deadlineMs = PYTHON_DEADLINE_MS, signal }: PythonRequest): Promise<PythonRunResult> {
	signal?.throwIfAborted();
	const deadlineAt = Date.now() + deadlineMs;
	const { vendor, server } = productionVendor();
	const missing = missingRuntime(vendor);
	if (missing) return failure(`Python sandbox unavailable: ${missing}.`, { unavailable: true });
	let begin!: () => void;
	const begun = new Promise<void>((resolve) => { begin = resolve; });
	let gaveUp = false;
	// Helper only: never the system-Chrome fallback, which runs --no-sandbox.
	const job = onHelperPage((page) => {
		begin();
		return runPythonOnPage(page, { code, mode, deadlineAt, signal }, server);
	}, () => !gaveUp);
	// The wait for the page counts against the deadline.
	const queued = await raceWork(Promise.race([begun, job.then(() => {}, () => {})]), deadlineAt, signal);
	if ("stop" in queued) {
		gaveUp = true;
		void job.catch(() => {});
		if (queued.stop === "abort") throw signal?.reason ?? new Error("The Python call was cancelled.");
		return failure("Time limit reached while waiting for the Python sandbox.", { timedOut: true });
	}
	try {
		return (await job)?.value ?? failure("Python sandbox unavailable: the app's browser helper could not start.", { unavailable: true });
	} catch (error) {
		if (signal?.aborted) throw error;
		// The helper was killed for the next job; this call's outcome stands.
		if (error instanceof PythonCleanupError) return error.result;
		return failure(`Python sandbox unavailable: ${errorText(error)}`, { unavailable: true });
	}
}

// ─── SVG rasterization ───────────────────────────────────────────────────────

/** The longer side of a render, in px (owner, 2026-11-28): resvg renders in
 *  the server process, and a computed figure's size is the model's choice. */
const MAX_RENDER_SIDE = 4096;

/** The declared size, pt at 4/3 px as the card shows it (owner, 2026-11-28:
 *  matplotlib sizes in pt), else 900×700; scaled down to MAX_RENDER_SIDE.
 *  Render-only: the stored SVG never changes. */
function svgViewport(svg: string, opts: RenderSvgOptions): { width: number; height: number } {
	const length = (m: RegExpMatchArray | null, fallback: number) => {
		const n = Number(m?.[1]) * (m?.[2] ? 4 / 3 : 1);
		return Number.isFinite(n) && n > 0 ? n : fallback;
	};
	const width = opts.width && opts.height ? opts.width : length(svg.match(/\bwidth\s*=\s*"?(\d+(?:\.\d+)?)(pt)?/i), 900);
	const height = opts.width && opts.height ? opts.height : length(svg.match(/\bheight\s*=\s*"?(\d+(?:\.\d+)?)(pt)?/i), 700);
	const long = Math.max(width, height);
	if (long <= MAX_RENDER_SIDE) return { width: Math.ceil(width), height: Math.ceil(height) };
	return {
		width: Math.max(1, Math.floor((width * MAX_RENDER_SIDE) / long)),
		height: Math.max(1, Math.floor((height * MAX_RENDER_SIDE) / long)),
	};
}

/** Canonicalize a raw Chrome screenshot for the model's eyes (2026-09-19 fix).
 *
 *  WHY: Chrome writes PNGs with a SPLIT IDAT stream (4KB chunks) — and
 *  Alibaba's vision decoder (behind OpenRouter's qwen3.8-flash, the
 *  visual-maker's look-model) rejected those outright during the
 *  2026-09-18/19 window: "The image format is illegal and cannot be opened",
 *  deterministically, at every size (50–800px) — while every single-IDAT
 *  form passed (a handcrafted 1×1, and sharp re-encodes). On a later re-test
 *  raw Chrome PNGs passed too (the upstream decoder was fixed or is flaky
 *  per backend), but the canonical form stays: PNG spec says the IDAT chunks
 *  are an arbitrary SPLIT of one zlib stream, so merging them is the more
 *  standard shape, byte-identical stream, zero re-encoding.
 *
 *  Pure Node on purpose (no sharp): historically the process already carried
 *  a native image lib via @huggingface/transformers' nested sharp + libvips,
 *  and importing the root sharp (Next's optional dependency) put a SECOND
 *  libvips into the process — macOS's ObjC runtime warns (duplicate
 *  GNotificationCenterDelegate, "mysterious crashes"). The transformers
 *  embedder died with wave 6 (2026-09-23) but the rule lives on: one native
 *  image lib per process; app code carries none. */
export function providerSafePng(png: Buffer): Buffer {
	const SIG_LEN = 8;
	if (png.length < SIG_LEN + 12 || png.subarray(0, SIG_LEN).toString("hex") !== "89504e470d0a1a0a") return png;
	// Walk the chunks once, merging the IDAT split into its canonical
	// single-chunk form (first IDAT's position, concatenated payload).
	const parts: Array<{ type: string; data: Buffer }> = [];
	let off = SIG_LEN;
	while (off + 12 <= png.length) {
		const len = png.readUInt32BE(off);
		if (off + 12 + len > png.length) break; // truncated tail — leave as-is
		parts.push({ type: png.subarray(off + 4, off + 8).toString("ascii"), data: png.subarray(off + 8, off + 8 + len) });
		off += 12 + len;
	}
	const idats = parts.filter((p) => p.type === "IDAT");
	if (idats.length < 2) return png; // already canonical
	const merged = Buffer.concat(idats.map((p) => p.data));
	let emittedIdat = false;
	const out: Buffer[] = [png.subarray(0, SIG_LEN)];
	for (const p of parts) {
		if (p.type !== "IDAT") out.push(chunk(p.type, p.data));
		else if (!emittedIdat) {
			out.push(chunk("IDAT", merged));
			emittedIdat = true;
		}
	}
	return Buffer.concat(out);
}

/** One PNG chunk (length + type + data + CRC32) — the spec's exact layout. */
function chunk(type: string, data: Buffer): Buffer {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** CRC-32 (PNG's polynomial, table-less) for chunk checksums. */
function crc32(buf: Buffer): number {
	let c = ~0;
	for (const byte of buf) {
		c ^= byte;
		for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
	}
	return ~c >>> 0;
}

async function renderSvg(svg: string, opts: RenderSvgOptions = {}): Promise<Buffer> {
	// Static native rasterization only. Ordinary figures get the same two
	// render-only repairs as their display; annotation inputs remain strict.
	// Native errors propagate to the existing visual-maker revision/failure
	// handling, never executable browser markup or a system Chrome fallback.
	const { width } = svgViewport(svg, opts);
	const { Resvg } = await import("@resvg/resvg-js");
	const source = opts.nativeOnly ? svg : svgImageSource(svg);
	const resvgAt = (fitTo: { mode: "width" | "height"; value: number }) =>
		new Resvg(source, { fitTo, font: { loadSystemFonts: true }, background: "#ffffff" });
	let resvg = resvgAt({ mode: "width", value: width });
	// A viewBox that disagrees with the declared size decides the height:
	// hold that side to the cap too, before render() allocates the canvas.
	if ((width * resvg.height) / resvg.width > MAX_RENDER_SIDE) resvg = resvgAt({ mode: "height", value: MAX_RENDER_SIDE });
	return providerSafePng(resvg.render().asPng());
}

// ─── PDF page rasterization (pdfjs paints, Skia hosts) ─────────────────

/** Decimal megapixels: at four bytes per pixel this is about 61 MiB per
 *  page canvas, before pdfjs/Skia's other working memory. */
export const MAX_PDF_CANVAS_PIXELS = 16_000_000;
export const MAX_PDF_CANVAS_SIDE = 8192;

/** Plan the allocation from the scale-1 viewport (including PDF rotation).
 *  Keep ordinary DPI/ceil arithmetic unchanged; oversized pages lose scale,
 *  never gain it. Exported as a pure seam so extreme geometry needs no canvas. */
export function pdfCanvasGeometry(baseWidth: number, baseHeight: number, dpi: number): {
	scale: number;
	width: number;
	height: number;
} {
	if (![baseWidth, baseHeight].every((n) => Number.isFinite(n) && n > 0)) {
		throw new Error("PDF page dimensions must be finite and positive");
	}
	if (!Number.isFinite(dpi) || dpi <= 0 || dpi / 72 === 0) {
		throw new Error("PDF render DPI must be finite and positive");
	}
	// Limit sides first, so the area calculation cannot overflow even when
	// the unscaled page dimensions or requested DPI are enormous.
	let scale = Math.min(dpi / 72, MAX_PDF_CANVAS_SIDE / baseWidth, MAX_PDF_CANVAS_SIDE / baseHeight);
	const area = (baseWidth * scale) * (baseHeight * scale);
	if (area > MAX_PDF_CANVAS_PIXELS) scale *= Math.sqrt(MAX_PDF_CANVAS_PIXELS / area);
	const dimensions = (s: number) => ({
		width: Math.max(1, Math.ceil(baseWidth * s)),
		height: Math.max(1, Math.ceil(baseHeight * s)),
	});
	const fits = ({ width, height }: { width: number; height: number }) =>
		width <= MAX_PDF_CANVAS_SIDE && height <= MAX_PDF_CANVAS_SIDE && width * height <= MAX_PDF_CANVAS_PIXELS;
	// Ceil can put an otherwise bounded floating-point viewport over budget.
	// Find a safe scale rather than clipping the viewport or allocating first.
	if (!fits(dimensions(scale))) {
		let low = 0;
		let high = scale;
		for (let i = 0; i < 64; i++) {
			const mid = low + (high - low) / 2;
			if (fits(dimensions(mid))) low = mid;
			else high = mid;
		}
		scale = low;
	}
	if (scale <= 0 || baseWidth * scale === 0 || baseHeight * scale === 0) {
		throw new Error("PDF page dimensions cannot be rendered at a positive scale");
	}
	return { scale, ...dimensions(scale) };
}

function checkPdfCrop({ x, y, width, height }: PdfCrop): void {
	if (![x, y, width, height].every(Number.isFinite)) throw new Error("PDF crop values must be finite numbers");
	if (width <= 0 || height <= 0) throw new Error("PDF crop width and height must be greater than 0");
	const slack = 1e-9;
	if (x < 0 || y < 0 || x + width > 1 + slack || y + height > 1 + slack) throw new Error("PDF crop must lie inside the page");
}

function pdfRenderOptions(opts: RenderPdfOptions) {
	const dpi = opts.dpi ?? 150;
	if (!Number.isFinite(dpi) || dpi <= 0 || dpi / 72 === 0) {
		throw new Error("PDF render DPI must be finite and positive");
	}
	const crop = opts.crop ?? { x: 0, y: 0, width: 1, height: 1 };
	checkPdfCrop(crop);
	const fitLongSide = opts.fitLongSide;
	if (fitLongSide !== undefined && !(Number.isFinite(fitLongSide) && fitLongSide > 0)) {
		throw new Error("PDF render fitLongSide must be finite and positive");
	}
	return { dpi, crop, fitLongSide };
}

/** Render an already-open page without reopening its source. The caller owns
 * the document. Cancellation waits for the render task to settle. */
export async function renderOpenPdfPage(page: PDFPageProxy, opts: RenderPdfOptions = {}, signal?: AbortSignal): Promise<Buffer> {
	return paintPdfPage(page, pdfRenderOptions(opts), signal);
}

async function paintPdfPage(page: PDFPageProxy, { dpi, crop, fitLongSide }: ReturnType<typeof pdfRenderOptions>, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	const { createCanvas } = await import("@napi-rs/canvas");
	signal?.throwIfAborted();
	const base = page.getViewport({ scale: 1 });
	const regionWidth = base.width * crop.width;
	const regionHeight = base.height * crop.height;
	const regionDpi = fitLongSide === undefined ? dpi : Math.min(dpi, (fitLongSide * 72) / Math.max(regionWidth, regionHeight));
	const geometry = pdfCanvasGeometry(regionWidth, regionHeight, regionDpi);
	// Shift the displayed (rotated) page under a crop-sized canvas.
	const viewport = page.getViewport({
		scale: geometry.scale,
		offsetX: -crop.x * base.width * geometry.scale,
		offsetY: -crop.y * base.height * geometry.scale,
	});
	const canvas = createCanvas(geometry.width, geometry.height);
	const ctx = canvas.getContext("2d");
	const task = page.render({
		canvasContext: ctx as unknown as CanvasRenderingContext2D,
		canvas: canvas as unknown as HTMLCanvasElement,
		viewport,
	});
	const abort = () => task.cancel();
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	try {
		await task.promise;
		signal?.throwIfAborted();
		return providerSafePng(canvas.toBuffer("image/png"));
	} catch (error) {
		// pdfjs rejects a cancelled render with its own exception type.
		signal?.throwIfAborted();
		throw error;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

/** Render PDF pages to PNGs — the sources-v0 pdf-reader's eyes.
 *
 *  History: pdfjs ALWAYS painted the pages (scale = dpi/72, the skill's
 *  zoom arithmetic) — first inside a headless Chrome tab (canvas shim,
 *  toDataURL, 2026-09-19), now into @napi-rs/canvas in this process (Wave
 *  E, 2026-10-10). The paint engine never changed; only the canvas host:
 *  Skia in-process via pdfjs-dist v6's own Node integration. No browser,
 *  no temp files, no base64 hop. */
async function renderPdfPages(
	pdfPath: string,
	pages: number[],
	opts: RenderPdfOptions = {},
): Promise<RenderedPdfPage[]> {
	const renderOpts = pdfRenderOptions(opts);
	// NATIVE CANVAS (Wave E, owner 2026-10-10): pdfjs paints into
	// @napi-rs/canvas in this process — no browser involved. pdfjs-dist v6's
	// own Node integration IS @napi-rs/canvas (its optionalDependency: the
	// NodeCanvasFactory requires it), so the paint engine is the exact code
	// that used to run in the Chrome shim tab; only the canvas host changed
	// (Skia in-process instead of a DOM canvas). Text-side pdf tools never
	// needed a browser; now renders don't either.
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const data = new Uint8Array(fs.readFileSync(path.resolve(pdfPath)));
	// Standard-font data as a directory path (live-smoke finding 2026-09-19:
	// without it pdfjs renders non-embedded standard fonts via fallback);
	// verbosity 0 = errors only (JBIG2 noise on scanned PDFs).
	const loadingTask = pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), verbosity: 0 });
	const doc = await loadingTask.promise;
	try {
		const out: RenderedPdfPage[] = [];
		for (const pageNo of pages) {
			if (pageNo < 1 || pageNo > doc.numPages) continue;
			const page = await doc.getPage(pageNo);
			out.push({ page: pageNo, png: await paintPdfPage(page, renderOpts) });
		}
		return out;
	} finally {
		await loadingTask.destroy().catch(() => {});
	}
}

// ─── the real API ────────────────────────────────────────────────────────────

export const realHeadless: HeadlessApi = {
	available() {
		// The helper binary exists by construction in the packaged app; in dev
		// it resolves via the electron package. System Chrome widens coverage.
		return browserServiceBinary() !== null || resolveChromeExecutablePath() !== null;
	},
	unavailableReason() {
		return browserServiceBinary() === null && resolveChromeExecutablePath() === null ? NO_CHROME_MESSAGE : null;
	},
	runDemo,
	runPython,
	pythonUnavailableReason: () => missingRuntime(productionVendor().vendor),
	renderSvg,
	renderPdfPages,
};
