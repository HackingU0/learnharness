/**
 * Demo pages run model-written markup. They must load in
 * memory (opaque origin), never as a file:// document that can read local
 * files, and requests for schemes other than web/data ones are aborted while
 * they run. The helper's page is reused, so the filter must come off again.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isIsolatedPageRequestAllowed, loadIsolatedPage } from "../src/agent/subagents/headless.ts";

type PausedHandler = (event: { requestId: string; request: { url: string } }) => void;

/** A page whose request guard is a CDP session on the browser target: the
 * fake has no puppeteer page interception to fall back on. */
function fakePage(opts: { setContentError?: Error; resetError?: Error } = {}) {
	const calls: string[] = [];
	const handlers = new Set<PausedHandler>();
	const decisions = new Map<string, string[]>();
	let loaded = false;
	const session = {
		on: (event: string, handler: PausedHandler) => {
			calls.push(`on ${event}`);
			if (event === "Fetch.requestPaused") handlers.add(handler);
			return session;
		},
		send: async (method: string, params: { requestId?: string; errorReason?: string } = {}) => {
			if (method === "Fetch.continueRequest") decisions.get(params.requestId!)!.push("continue");
			else if (method === "Fetch.failRequest") decisions.get(params.requestId!)!.push(`abort ${params.errorReason}`);
			else calls.push(method);
		},
		detach: async () => {
			calls.push("detach");
			handlers.clear();
		},
	};
	const page = {
		goto: async (url: string) => {
			calls.push(`goto ${url}`);
			if (loaded && opts.resetError) throw opts.resetError;
			loaded = false;
			return null;
		},
		setContent: async (html: string, options: { waitUntil?: string }) => {
			calls.push(`setContent ${html} ${options.waitUntil}`);
			if (opts.setContentError) throw opts.setContentError;
			loaded = true;
		},
		browser: () => ({ target: () => ({ createCDPSession: async () => {
			calls.push("attach browser");
			return session;
		} }) }),
	};
	/** Pause one request on the guard session; returns what was decided for its id there. */
	let seq = 0;
	const request = (url: string) => {
		const requestId = `interception-job-${++seq}.0`;
		decisions.set(requestId, []);
		for (const handler of handlers) handler({ requestId, request: { url } });
		return decisions.get(requestId)!;
	};
	return { page: page as unknown as Parameters<typeof loadIsolatedPage>[0], calls, handlers, request };
}

describe("isolated page request filter", () => {
	it("allows web, data, blob and about URLs", () => {
		for (const url of [
			"https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js",
			"http://example.com/x.js",
			"data:image/png;base64,AAAA",
			"blob:null/1b4e28ba-2fa1-11d2-883f-0016d3cca427",
			"about:blank",
		]) {
			assert.equal(isIsolatedPageRequestAllowed(url), true, url);
		}
	});

	it("rejects file and browser-internal URLs, whatever their case", () => {
		for (const url of [
			"file:///etc/passwd",
			"FILE:///Users/someone/.ssh/id_ed25519",
			"file://localhost/C:/Users/someone/auth.json",
			"chrome://settings",
			"devtools://devtools/bundled/inspector.html",
			"chrome-extension://abc/x.js",
			"not a url",
		]) {
			assert.equal(isIsolatedPageRequestAllowed(url), false, url);
		}
	});
});

describe("loadIsolatedPage", () => {
	it("writes the markup into about:blank with the filter on, never navigating to a file", async () => {
		const fake = fakePage();
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		assert.deepEqual(fake.calls, ["attach browser", "on Fetch.requestPaused", "Fetch.enable", "goto about:blank", "setContent <p>demo</p> load"]);
		assert.ok(!fake.calls.some((call) => call.includes("file:")));
		assert.deepEqual(fake.request("https://cdn.example/lib.js"), ["continue"]);
		assert.deepEqual(fake.request("file:///etc/passwd"), ["abort AccessDenied"]);
		await cleanup();
	});

	it("answers each pause on the browser-level session that paused it, so worker requests cannot stall", async () => {
		// puppeteer-core 25.8's page interception answered a dedicated worker's
		// requests on the worker's own session (no Fetch domain there): they stalled.
		const fake = fakePage();
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		assert.deepEqual(fake.calls.slice(0, 3), ["attach browser", "on Fetch.requestPaused", "Fetch.enable"], "listens before anything can pause");
		const urls = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `http://127.0.0.1:8080/data.json?i=${i}`);
		assert.deepEqual(urls.map((url) => fake.request(url)), urls.map(() => ["continue"]), "one decision per paused request id");
		await cleanup();
	});

	it("cleanup removes the filter so the reused helper page is left as it was", async () => {
		const fake = fakePage();
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		fake.calls.length = 0;
		await cleanup();
		assert.deepEqual(fake.calls, ["goto about:blank", "Fetch.disable", "detach"]);
		await cleanup();
		assert.equal(fake.calls.length, 3, "retirement is idempotent");
		assert.equal(fake.handlers.size, 0);
	});

	it("commits a fresh about:blank under the guard first, even when already on about:blank", async () => {
		// setContent keeps the current document and origin, and the browser-level
		// guard does not pause requests from a document committed before it.
		const fake = fakePage();
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		const at = (call: string) => fake.calls.findIndex((c) => c.startsWith(call));
		assert.ok(at("Fetch.enable") < at("goto about:blank") && at("goto about:blank") < at("setContent"), fake.calls.join(" → "));
		await cleanup();
	});

	it("cleans up and rethrows when the page fails to load", async () => {
		const fake = fakePage({ setContentError: new Error("Navigation timeout of 30000 ms exceeded") });
		await assert.rejects(loadIsolatedPage(fake.page, "<p>demo</p>"), /Navigation timeout/);
		assert.deepEqual(fake.calls.slice(-3), ["goto about:blank", "Fetch.disable", "detach"]);
		assert.equal(fake.handlers.size, 0);
	});

	it("keeps guarding if retirement fails rather than releasing a live document", async () => {
		const fake = fakePage({ resetError: new Error("reset failed") });
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		await assert.rejects(cleanup(), /Could not retire/);
		assert.equal(fake.handlers.size, 1);
		assert.deepEqual(fake.request("file:///canary"), ["abort AccessDenied"]);
		assert.ok(!fake.calls.includes("Fetch.disable"));
		assert.ok(!fake.calls.includes("detach"));
	});
});
