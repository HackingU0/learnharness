/** Execute the real helper entry with fake Electron; no display or user profile. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { stopBrowserService } from "../scripts/smoke-demo-runtime.mjs";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const requireMain = createRequire(mainFile);

function helperFixture(connected = true, channel = true, switches: Record<string, string> = {}, ports = [54321]) {
	let allowAppReady!: () => void;
	const appReady = new Promise<void>((resolve) => { allowAppReady = resolve; });
	let allowReadiness!: () => void;
	const readiness = new Promise<void>((resolve) => { allowReadiness = resolve; });
	const state = { quits: 0, exits: [] as number[], windows: 0, readinessCalls: 0, stdinReads: 0, signal: undefined as AbortSignal | undefined, permissionsAtWindow: false, downloadsAtWindow: false, policiesAtLoad: [] as string[], paths: [] as [string, string][], appended: [] as string[][] };
	const logs: string[] = [];
	const errors: string[] = [];
	// Match Electron 44's Windows override, not a native pipe.
	const stdin = new Readable({ read() {} });
	stdin.push(null);
	const process = Object.assign(new EventEmitter(), {
		platform: "win32", argv: ["electron", "--browser-service"], env: {},
		connected, channel: channel ? {} : undefined,
	});
	Object.defineProperty(process, "stdin", { get() { state.stdinReads++; return stdin; } });
	const app = Object.assign(new EventEmitter(), {
		setName() {}, commandLine: { appendSwitch(...args: string[]) { state.appended.push(args); }, hasSwitch: (name: string) => name in switches },
		getPath: (name: string) => (assert.equal(name, "userData"), path.join("/home", "user", "LearnHarness")),
		setPath(name: string, value: string) { state.paths.push([name, value]); },
		whenReady: () => appReady,
		quit() { state.quits++; }, exit(code: number) { state.exits.push(code); },
	});
	type OpenHandler = (details: { url: string }) => object;
	const openHandlers: OpenHandler[] = [];
	const webrtcPolicies: string[] = [];
	const webContents = () => ({
		setWindowOpenHandler(handler: OpenHandler) { openHandlers.push(handler); },
		setWebRTCIPHandlingPolicy(policy: string) { webrtcPolicies.push(policy); },
	});
	const permissions: {
		request?: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void;
		check?: (contents: unknown, permission: string) => boolean;
	} = {};
	const downloads = new EventEmitter();
	const session = { defaultSession: {
		setPermissionRequestHandler(handler: typeof permissions.request) { permissions.request = handler; },
		setPermissionCheckHandler(handler: typeof permissions.check) { permissions.check = handler; },
		on(event: string, handler: (...args: unknown[]) => void) { downloads.on(event, handler); },
	} };
	class FakeWindow {
		webContents = webContents();
		constructor() {
			state.windows++;
			state.permissionsAtWindow = permissions.request !== undefined && permissions.check !== undefined;
			state.downloadsAtWindow = downloads.listenerCount("will-download") > 0;
			// Electron announces a window's webContents while constructing it.
			app.emit("web-contents-created", {}, this.webContents);
		}
		async loadURL(url: string) {
			assert.equal(url, "about:blank");
			state.policiesAtLoad = [...webrtcPolicies];
		}
	}
	const net = {
		createServer: () => {
			const port = ports.length > 1 ? ports.shift()! : ports[0]!;
			return Object.assign(new EventEmitter(), {
				listen(_port: number, _host: string, callback: () => void) { callback(); },
				address: () => ({ port }), close(callback: () => void) { callback(); },
			});
		},
	};
	const waitForBrowserService = (_port: number, { signal }: { signal: AbortSignal }) => {
		state.readinessCalls++;
		state.signal = signal;
		return new Promise<void>((resolve, reject) => {
			if (signal.aborted) return reject(signal.reason);
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			readiness.then(resolve);
		});
	};
	runInNewContext(mainSource, {
		require: (id: string) => id === "electron" ? { app, BrowserWindow: FakeWindow, session }
			: id === "node:net" ? net
			: id === "./browser-service-readiness.cjs" ? { waitForBrowserService }
			: requireMain(id),
		process, __dirname: path.dirname(mainFile), AbortController,
		console: { log: (line: string) => logs.push(line), error: (...parts: unknown[]) => errors.push(parts.join(" ")) },
	}, { filename: mainFile });
	return {
		state, logs, errors, stdin, process, allowAppReady, allowReadiness, app, webContents, openHandlers, webrtcPolicies, permissions, downloads,
		disconnect() { process.connected = false; process.emit("disconnect"); },
	};
}

describe("browser-service IPC-owned lifetime", () => {
	it("ignores synthetic Windows stdin EOF while IPC remains connected", async () => {
		const helper = helperFixture();
		helper.stdin.resume();
		await turn();
		assert.equal(helper.stdin.readableEnded, true);
		assert.equal(helper.state.stdinReads, 0);
		assert.equal(helper.state.quits, 0);
		helper.allowAppReady();
		await turn();
		assert.equal(helper.state.readinessCalls, 1);
		assert.equal(helper.state.signal?.aborted, false);
		helper.allowReadiness();
		await turn();
		assert.deepEqual(helper.logs, ["BROWSER_SERVICE_CDP 54321"]);
		assert.deepEqual(helper.state.exits, []);
		helper.disconnect();
		assert.equal(helper.state.quits, 1);
	});

	it("disconnect during readiness aborts it, quits once, and never announces", async () => {
		const helper = helperFixture();
		helper.allowAppReady();
		await turn();
		assert.equal(helper.state.readinessCalls, 1);
		helper.disconnect();
		helper.disconnect();
		await turn();
		assert.equal(helper.state.signal?.aborted, true);
		assert.equal(helper.state.quits, 1);
		assert.deepEqual(helper.logs, []);
		assert.deepEqual(helper.errors, []);
		assert.deepEqual(helper.state.exits, []);
		assert.equal(helper.state.stdinReads, 0);
	});

	// Owner decision 2026-11-28: Electron 44 ignores --remote-debugging-port=65535.
	it("never hands DevTools port 65535: asks the kernel again", async () => {
		const helper = helperFixture(true, true, {}, [65535, 40000]);
		helper.allowAppReady();
		await turn(); await turn();
		helper.allowReadiness();
		await turn();
		assert.deepEqual(helper.state.appended, [["remote-debugging-port", "40000"]]);
		assert.deepEqual(helper.logs, ["BROWSER_SERVICE_CDP 40000"]);
		helper.disconnect();
	});

	it("owns disconnect before app.whenReady resolves", async () => {
		const helper = helperFixture();
		helper.disconnect();
		await turn();
		assert.equal(helper.state.quits, 1);
		assert.equal(helper.state.windows, 0);
		assert.deepEqual(helper.logs, []);
	});

	it("keeps its Chromium profile out of the app's, unless the command line names one", () => {
		const own = helperFixture();
		// Set while the module loads: before app-ready creates the default session.
		assert.deepEqual(own.state.paths, [["userData", path.join("/home", "user", "LearnHarness", "browser-service")]]);
		assert.equal(own.state.windows, 0);
		// The packaged smoke gate passes its scratch profile explicitly.
		assert.deepEqual(helperFixture(true, true, { "user-data-dir": "/scratch/browser-profile" }).state.paths, []);
	});

	it("denies every window open and permission before its page exists", async () => {
		const helper = helperFixture();
		helper.allowAppReady();
		await turn();
		assert.equal(helper.state.windows, 1);
		assert.equal(helper.state.permissionsAtWindow, true);
		// The helper page's own webContents got a handler; so does any later one.
		assert.equal(helper.openHandlers.length, 1);
		helper.app.emit("web-contents-created", {}, helper.webContents());
		assert.equal(helper.openHandlers.length, 2);
		// Spread: the result comes from the vm realm (another Object.prototype).
		for (const handler of helper.openHandlers) assert.deepEqual({ ...handler({ url: "http://127.0.0.1:9/popup" }) }, { action: "deny" });
		// Not even the app window's allowlist.
		const granted: boolean[] = [];
		for (const permission of ["media", "clipboard-sanitized-write", "local-fonts", "notifications"]) {
			helper.permissions.request?.({}, permission, (ok) => granted.push(ok));
			assert.equal(helper.permissions.check?.({}, permission), false);
		}
		assert.deepEqual(granted, [false, false, false, false]);
	});

	it("cancels every download before its page exists, so no Save dialog can open", async () => {
		const helper = helperFixture();
		helper.allowAppReady();
		await turn();
		assert.equal(helper.state.windows, 1);
		assert.equal(helper.state.downloadsAtWindow, true);
		// A data: or blob: link with `download` reaches here without any request the guard sees.
		let prevented = 0;
		helper.downloads.emit("will-download", { preventDefault() { prevented++; } }, {}, {});
		assert.equal(prevented, 1);
	});

	// Owner decision 2026-11-28: CSP cannot stop WebRTC (Electron 44 ignores
	// `webrtc 'block'`), so every helper page sends no UDP. TURN over TCP remains.
	it("keeps WebRTC off UDP on every page, before its first load", async () => {
		const helper = helperFixture();
		helper.allowAppReady();
		await turn();
		assert.equal(helper.state.windows, 1);
		assert.deepEqual(helper.state.policiesAtLoad, ["disable_non_proxied_udp"], "the helper page's own webContents, before about:blank loads");
		helper.app.emit("web-contents-created", {}, helper.webContents());
		assert.deepEqual(helper.webrtcPolicies, ["disable_non_proxied_udp", "disable_non_proxied_udp"], "and any later one");
	});

	it("fails closed without both a connected IPC channel and connection state", async () => {
		for (const [connected, channel] of [[false, false], [true, false], [false, true]]) {
			const helper = helperFixture(connected, channel);
			await turn();
			assert.deepEqual(helper.state.exits, [1]);
			assert.match(helper.errors.join("\n"), /requires connected parent IPC/);
			assert.equal(helper.state.windows, 0);
			assert.equal(helper.state.readinessCalls, 0);
			assert.equal(helper.state.stdinReads, 0);
			assert.equal(helper.process.listenerCount("disconnect"), 0);
		}
	});
});

describe("browser-service probe cleanup", () => {
	it("requests IPC disconnect and accepts actual exit without a close event", async () => {
		const helper = Object.assign(new EventEmitter(), {
			pid: 123, connected: true, exitCode: null as number | null, signalCode: null,
			disconnect() {
				helper.connected = false;
				queueMicrotask(() => { helper.exitCode = 0; helper.emit("exit", 0, null); });
			},
		});
		assert.deepEqual(await stopBrowserService(helper), { code: 0, signal: null, requested: true });
		assert.equal(helper.listenerCount("exit"), 0);
		assert.equal(helper.listenerCount("error"), 0);
	});

	it("does not label an already-exited helper as parent-requested shutdown", async () => {
		const helper = { pid: 123, connected: false, exitCode: 0, signalCode: null,
			disconnect() { assert.fail("must not request shutdown after early exit"); } };
		assert.deepEqual(await stopBrowserService(helper), { code: 0, signal: null, requested: false });
	});
});
