import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The Python sandbox page loads Pyodide, its wheels and the CJK fonts from
 * this origin only. Nothing serves it over the network: the helper page's
 * request guard answers it from memory (headless.ts). `.invalid` never
 * resolves, so a request that slipped past the guard would still go nowhere.
 */
export const ASSET_ORIGIN = "https://lh-assets.invalid";

/** The fonts the harness registers, in vendor/fonts (see its README). */
export const FONT_FILES = ["NotoSansSC-Regular.gb2312.otf", "NotoSansSC-Bold.gb2312.otf"] as const;

const CONTENT_TYPES: Record<string, string> = {
	".mjs": "text/javascript",
	".js": "text/javascript",
	// compileStreaming refuses anything else.
	".wasm": "application/wasm",
	".json": "application/json",
	".zip": "application/zip",
	".whl": "application/zip",
	".otf": "font/otf",
};

export function assetContentType(name: string): string {
	return CONTENT_TYPES[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

/** A response for one asset-origin request; `body` is base64, as CDP takes it. */
export interface AssetReply {
	status: 200 | 404;
	contentType: string;
	body: string;
}

/** Answers asset-origin URLs (404 for unknown names); null for every other URL. */
export type AssetServer = (url: string) => AssetReply | null;

/**
 * Serve `<vendor>/pyodide/*` (whatever setup-pyodide.mjs put there) and the
 * fonts. Names must match a file exactly, so encoded paths and dot segments
 * cannot reach anything else. Each file is read and encoded once, then kept.
 */
export function vendorAssets(vendor: string): AssetServer {
	const listings = new Map<string, Set<string>>();
	const served = (dir: "pyodide" | "fonts") => {
		let names = listings.get(dir);
		if (!names) {
			const present = fs.existsSync(path.join(vendor, dir)) ? fs.readdirSync(path.join(vendor, dir)) : [];
			names = new Set(dir === "pyodide" ? present : present.filter((name) => (FONT_FILES as readonly string[]).includes(name)));
			listings.set(dir, names);
		}
		return names;
	};
	const bodies = new Map<string, string>();
	return (url) => {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return null;
		}
		if (parsed.origin !== ASSET_ORIGIN) return null;
		const [, dir, name] = /^\/(pyodide|fonts)\/([^/]+)$/.exec(parsed.pathname) ?? [];
		if ((dir !== "pyodide" && dir !== "fonts") || !name || !served(dir).has(name)) return { status: 404, contentType: "text/plain", body: "" };
		const file = path.join(vendor, dir, name);
		let body = bodies.get(file);
		if (body === undefined) {
			body = fs.readFileSync(file).toString("base64");
			bodies.set(file, body);
		}
		return { status: 200, contentType: assetContentType(name), body };
	};
}

/** The packaged server runs from its standalone dir; dev from the repo root. */
let production: { vendor: string; server: AssetServer } | undefined;
export function productionVendor(): { vendor: string; server: AssetServer } {
	const vendor = path.join(process.cwd(), "vendor");
	return production ??= { vendor, server: vendorAssets(vendor) };
}

/** Why the runtime files cannot be used, or null when they look complete. */
export function missingRuntime(vendor: string): string | null {
	const missing = ["pyodide/pyodide.mjs", "pyodide/pyodide-lock.json", ...FONT_FILES.map((font) => `fonts/${font}`)]
		.filter((file) => !fs.existsSync(path.join(vendor, file)));
	return missing.length ? `runtime files missing from ${vendor} (${missing.join(", ")}); run npm run pyodide:setup` : null;
}
