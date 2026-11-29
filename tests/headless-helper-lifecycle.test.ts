import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { after, it, mock } from "node:test";
import puppeteer, { type Browser } from "puppeteer-core";
import { FONT_FILES } from "../src/agent/python/assets.ts";
import { realHeadless } from "../src/agent/subagents/headless.ts";

// Electron 44's `require("electron")` lazily spawns `install.js` to download
// the ~100 MB Electron binary when none is present (e.g., fresh Ubuntu CI
// quality runners). This file mocks `child_process.spawn` and never runs a
// real Electron binary; overriding the dist path skips any network download.
const previousElectronOverride = process.env.ELECTRON_OVERRIDE_DIST_PATH;
process.env.ELECTRON_OVERRIDE_DIST_PATH = "/mock-electron";
after(() => {
	if (previousElectronOverride === undefined) delete process.env.ELECTRON_OVERRIDE_DIST_PATH;
	else process.env.ELECTRON_OVERRIDE_DIST_PATH = previousElectronOverride;
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

/** Production entry point, with only process/CDP transport mocked. No process,
 * browser, DNS lookup or socket is actually opened by this fixture. */
function lifecycleFixture() {
	const killed: number[] = [];
	const spawned = deferred(), heldLoad = deferred(), releaseLoad = deferred();
	let pauseHandshake = false, failSpawns = false, connections = 0, disconnects = 0, launches = 0;
	const helpers: ReturnType<typeof makeHelper>[] = [];
	function makeHelper(id: number) {
		let liveDocument = false, guarded = false;
		const owner = { alive: true, failRetirement: false, holdNextLoad: false };
		const proc = Object.assign(new EventEmitter(), {
			exitCode: null as number | null,
			stdout: new EventEmitter(), stderr: new EventEmitter(),
			kill: () => { killed.push(id); owner.alive = false; proc.exitCode = 0; return true; },
		});
		/** Attached guard sessions (the request filter's CDP sessions). */
		const guards = new Set<EventEmitter>();
		const browserTarget = { createCDPSession: async () => {
			const session = Object.assign(new EventEmitter(), {
				send: async (method: string) => {
					if (method === "Fetch.enable") guarded = true;
					if (method === "Fetch.disable") guarded = false;
					if (method === "Target.getTargets") return { targetInfos: [{ targetId: `page-${id}`, type: "page" }] };
				},
				detach: async () => { guards.delete(session); },
			});
			guards.add(session);
			return session;
		} };
		const page = Object.assign(new EventEmitter(), {
			target: () => ({ type: () => "page" }), url: () => "about:blank",
			browser: () => ({ target: () => browserTarget }),
			setContent: async () => {
				assert.equal(owner.alive, true);
				assert.equal(guarded, true);
				liveDocument = true;
				if (owner.holdNextLoad) { owner.holdNextLoad = false; heldLoad.resolve(); await releaseLoad.promise; }
			},
			goto: async () => {
				if (!owner.alive) throw new Error(`dead helper ${id}: goto`);
				if (liveDocument && owner.failRetirement) throw new Error(`owned retirement failure ${id}`);
				liveDocument = false;
			},
		});
		const browser = {
			pages: async () => {
				if (!owner.alive) throw new Error(`dead helper ${id}: pages`);
				return [page];
			},
			// A client disconnect detaches every session it attached, the guard included.
			disconnect: async () => { disconnects++; guards.clear(); },
		} as unknown as Browser;
		const handshake = () => proc.stdout.emit("data", Buffer.from(`BROWSER_SERVICE_CDP ${46000 + id}\n`));
		/** Attached guards still filtering requests (the old page "request" listener). */
		const liveGuards = () => [...guards].filter((session) => session.listenerCount("Fetch.requestPaused") > 0).length;
		return { id, owner, proc, page, browser, handshake, guarded: () => guarded, liveGuards };
	}
	mock.method(childProcess, "spawn", (() => {
		const helper = makeHelper(helpers.length + 1);
		helpers.push(helper);
		spawned.resolve();
		if (failSpawns) queueMicrotask(() => { helper.proc.exitCode = 1; helper.proc.emit("exit", 1); });
		else if (!pauseHandshake) queueMicrotask(helper.handshake);
		return helper.proc;
	}) as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
	mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
		const id = Number(new URL(String(input)).port) - 46000;
		return new Response(JSON.stringify({ webSocketDebuggerUrl: `ws://owned.invalid/${id}` }));
	});
	mock.method(puppeteer, "connect", async (options: Parameters<typeof puppeteer.connect>[0]) => {
		connections++;
		const id = Number(new URL(options.browserWSEndpoint!).pathname.slice(1));
		return helpers[id - 1]!.browser;
	});
	// The system-Chrome fallback; Python must never reach it.
	mock.method(puppeteer, "launch", async () => {
		launches++;
		throw new Error("no system Chrome in this fixture");
	});
	return {
		helpers, killed, spawned, heldLoad, releaseLoad, connections: () => connections, disconnects: () => disconnects, launches: () => launches,
		pauseHandshake() { pauseHandshake = true; },
		failSpawns() { failSpawns = true; },
		releaseHandshakes() { pauseHandshake = false; for (const helper of helpers) helper.handshake(); },
		dispose() {
			// Mark mocks dead before restoring spawn: the next test must not reuse
			// this fixture's module-global helper, or start a real process.
			for (const helper of helpers) { helper.owner.alive = false; helper.proc.exitCode = 0; }
			mock.restoreAll(); syncBuiltinESMExports();
		},
	};
}

it("each job disconnects its own connection and leaves the one helper resident", { timeout: 5_000 }, async () => {
	const fixture = lifecycleFixture();
	try {
		for (const html of ["<p>one</p>", "<p>two</p>", "<p>three</p>"]) assert.equal((await realHeadless.runDemo(html, { settleMs: 0 })).ok, true);
		// A connection left open keeps receiving every later job's page events.
		assert.equal(fixture.connections(), 3);
		assert.equal(fixture.disconnects(), 3);
		assert.equal(fixture.helpers.length, 1, "disconnect, never close: no respawn");
		assert.deepEqual(fixture.killed, []);
	} finally { fixture.dispose(); }
});

it("a queued production demo acquires a fresh helper after the active helper cannot retire", { timeout: 5_000 }, async () => {
	const fixture = lifecycleFixture();
	try {
		assert.equal((await realHeadless.runDemo("<p>warm</p>", { settleMs: 0 })).ok, true);
		const original = fixture.helpers[0]!;
		original.owner.failRetirement = true;
		original.owner.holdNextLoad = true;
		const first = realHeadless.runDemo("<p>failed retirement</p>", { settleMs: 0 });
		await fixture.heldLoad.promise;
		const second = realHeadless.runDemo("<p>queued success</p>", { settleMs: 0 });
		// Drain cached-import microtasks while the first document is explicitly
		// held; the queue must not acquire/capture another Browser yet.
		await setImmediate();
		const acquiredWhileHeld = fixture.connections();
		fixture.releaseLoad.resolve();
		const [failed, next] = await Promise.allSettled([first, second]);
		assert.equal(failed.status, "rejected");
		assert.match((failed as PromiseRejectedResult).reason.message, /Could not retire/);
		assert.equal(next.status, "fulfilled", "queued work must not retain the killed Browser");
		assert.equal((next as PromiseFulfilledResult<{ ok: boolean }>).value.ok, true);
		assert.equal(acquiredWhileHeld, 2, "only warm and active jobs have connected");
		assert.deepEqual(fixture.killed, [1]);
		assert.equal(original.owner.alive, false, "the unretired original helper is discarded");
		assert.equal(original.guarded(), true);
		assert.equal(original.liveGuards(), 1, "guard remains until the failed helper is killed");
		assert.equal(fixture.helpers.length, 2);
		assert.equal(fixture.helpers[1]!.owner.alive, true);
		assert.equal(fixture.helpers[1]!.guarded(), false);
		assert.equal(fixture.helpers[1]!.liveGuards(), 0);
	} finally { fixture.dispose(); }
});

it("concurrent cold-start production demos cannot replace the helper whose retirement fails", { timeout: 5_000 }, async () => {
	const fixture = lifecycleFixture();
	fixture.pauseHandshake();
	try {
		const first = realHeadless.runDemo("<p>cold failing helper</p>", { settleMs: 0 });
		await fixture.spawned.promise;
		const original = fixture.helpers[0]!;
		original.owner.failRetirement = true;
		const second = realHeadless.runDemo("<p>cold queued success</p>", { settleMs: 0 });
		await setImmediate();
		const spawnedBeforeHandshake = fixture.helpers.length;
		fixture.releaseHandshakes();
		const [failed, next] = await Promise.allSettled([first, second]);
		assert.equal(failed.status, "rejected");
		assert.match((failed as PromiseRejectedResult).reason.message, /Could not retire/);
		assert.equal(next.status, "fulfilled", "the queued job must start on its own fresh helper");
		assert.equal((next as PromiseFulfilledResult<{ ok: boolean }>).value.ok, true);
		assert.equal(spawnedBeforeHandshake, 1, "cold acquisition itself must be inside the page queue");
		assert.deepEqual(fixture.killed, [1], "never kill a later helper instead of the failed document's owner");
		assert.equal(original.owner.alive, false, "no original unretired helper remains alive");
		assert.equal(original.guarded(), true);
		assert.equal(original.liveGuards(), 1);
		assert.equal(fixture.helpers.length, 2);
		assert.equal(fixture.helpers[1]!.owner.alive, true);
		assert.equal(fixture.helpers[1]!.guarded(), false);
		assert.equal(fixture.helpers[1]!.liveGuards(), 0);
	} finally { fixture.dispose(); }
});

// runPython reads <cwd>/vendor (the packaged server's cwd is its standalone
// dir). A stand-in vendor lets it reach the queue; no Pyodide is loaded here.
const sandboxCwd = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sandbox-cwd-"));
for (const file of ["pyodide/pyodide.mjs", "pyodide/pyodide-lock.json", ...FONT_FILES.map((font) => `fonts/${font}`)]) {
	fs.mkdirSync(path.dirname(path.join(sandboxCwd, "vendor", file)), { recursive: true });
	fs.writeFileSync(path.join(sandboxCwd, "vendor", file), "stand-in");
}
after(() => fs.rmSync(sandboxCwd, { recursive: true, force: true }));
async function inSandboxCwd(fn: () => Promise<void>): Promise<void> {
	const original = process.cwd();
	process.chdir(sandboxCwd);
	try { await fn(); } finally { process.chdir(original); }
}

it("Python waiting behind a demo returns at its deadline, and its queued job never starts", { timeout: 5_000 }, () => inSandboxCwd(async () => {
	const fixture = lifecycleFixture();
	try {
		assert.equal((await realHeadless.runDemo("<p>warm</p>", { settleMs: 0 })).ok, true);
		fixture.helpers[0]!.owner.holdNextLoad = true;
		const demo = realHeadless.runDemo("<p>holding the page</p>", { settleMs: 0 });
		await fixture.heldLoad.promise;
		const started = Date.now();
		const result = await realHeadless.runPython({ code: "print(1)", mode: "png", deadlineMs: 150 });
		const waited = Date.now() - started;
		assert.ok(waited >= 140 && waited < 1_000, `returned after ${waited} ms`);
		assert.equal(result.ok, false);
		assert.equal(result.timedOut, true);
		assert.match(result.error!, /waiting for the Python sandbox/);
		fixture.releaseLoad.resolve();
		assert.equal((await demo).ok, true);
		// The abandoned job's turn passes without connecting or touching the page.
		assert.equal((await realHeadless.runDemo("<p>after</p>", { settleMs: 0 })).ok, true);
		assert.equal(fixture.connections(), 3, "warm, held and after; never the abandoned Python job");
	} finally { fixture.dispose(); }
}));

it("Python refuses when the helper cannot start, and never launches system Chrome", { timeout: 5_000 }, () => inSandboxCwd(async () => {
	const fixture = lifecycleFixture();
	fixture.failSpawns();
	try {
		const result = await realHeadless.runPython({ code: "print(1)", mode: "png" });
		assert.equal(result.ok, false);
		assert.equal(result.error, "Python sandbox unavailable: the app's browser helper could not start.");
		assert.equal(result.unavailable, true);
		// Present runtime files: the visual maker offers run_python, and only a call finds the helper down.
		assert.equal(realHeadless.pythonUnavailableReason(), null);
		assert.equal(fixture.launches(), 0);
		// Demos, by contrast, still fall back to system Chrome.
		await assert.rejects(realHeadless.runDemo("<p>demo</p>", { settleMs: 0 }), /no system Chrome/);
		assert.equal(fixture.launches(), 1);
	} finally { fixture.dispose(); }
}));
