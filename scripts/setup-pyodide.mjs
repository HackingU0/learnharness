/**
 * setup-pyodide.mjs — put the Python sandbox's pinned runtime in vendor/pyodide/.
 *
 * Pyodide 314.0.8 core plus the wheels of numpy, matplotlib and sympy and
 * everything they depend on (per pyodide-lock.json). The directory is
 * gitignored; `npm run dev` and `npm run build` run this first, and
 * next.config.ts traces it into the packaged server.
 *
 * Every file is checked by sha256. Core files: the hashes below, taken from
 * the npm package pyodide@314.0.8 after its tarball matched the registry's
 * integrity (the CDN serves the same bytes). Wheels: the hashes in the lock.
 * A file already present and correct is kept, so a repeat run only reads and
 * hashes about 31 MB, with no network. Any mismatch fails the run and leaves
 * the file out.
 *
 *   node scripts/setup-pyodide.mjs [--from <dir>]
 *   PYODIDE_BASE_URL overrides https://cdn.jsdelivr.net/pyodide/v314.0.8/full/
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const PYODIDE_VERSION = "314.0.8";
/** What the sandbox loads; the runtime's list must match (pinned by a test). */
export const PYODIDE_PACKAGES = ["numpy", "matplotlib", "sympy"];
const DEFAULT_BASE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const CORE = {
	"pyodide.mjs": "1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70",
	"pyodide.asm.mjs": "22514b8be6980e28a02c8b1d6387ce8dfe666fc4edf8d547cff5dce29ff4d972",
	"pyodide.asm.wasm": "e14d49ceca9b4a0e274ea918f3a898de2d3880b6e5573a6cfe1a2267ecc70329",
	"python_stdlib.zip": "2bd3394a145bfbbe5bbc9d9d6ab9136abbb986c6fef6c142b3a2962227aa5c28",
	"pyodide-lock.json": "5dc2fc119108bc148c7457dc86e7675b5c87e1cafd420b9c34c1eaef7b36c010",
};

/** Wheel file name → sha256 for the packages and everything they depend on. */
export function wheelClosure(lock, roots = PYODIDE_PACKAGES) {
	const files = {};
	const visit = (name) => {
		const entry = lock.packages?.[name.toLowerCase()];
		if (!entry) throw new Error(`pyodide-lock.json has no package "${name}"`);
		if (entry.file_name in files) return;
		files[entry.file_name] = entry.sha256;
		for (const dependency of entry.depends ?? []) visit(dependency);
	};
	roots.forEach(visit);
	return files;
}

/** Every file the sandbox needs, name → sha256, reading the lock already in `dir`. */
export function pyodideFiles(dir) {
	const lock = JSON.parse(fs.readFileSync(path.join(dir, "pyodide-lock.json"), "utf8"));
	return { ...CORE, ...wheelClosure(lock) };
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function setup({ dir, from, baseUrl }) {
	fs.mkdirSync(dir, { recursive: true });
	const source = from ?? baseUrl;
	let fetched = 0;
	const ensure = async (name, expected) => {
		const target = path.join(dir, name);
		if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === expected) return;
		let data;
		if (from) data = fs.readFileSync(path.join(from, name));
		else {
			const response = await fetch(new URL(name, baseUrl));
			if (!response.ok) throw new Error(`${name}: HTTP ${response.status} from ${baseUrl}`);
			data = Buffer.from(await response.arrayBuffer());
		}
		const actual = sha256(data);
		if (actual !== expected) throw new Error(`sha256 mismatch for ${name} from ${source}: expected ${expected}, got ${actual}`);
		fs.writeFileSync(`${target}.partial`, data);
		fs.renameSync(`${target}.partial`, target);
		fetched++;
	};
	// The lock decides the wheel set, so it is verified before it is read.
	await ensure("pyodide-lock.json", CORE["pyodide-lock.json"]);
	const files = pyodideFiles(dir);
	for (const [name, expected] of Object.entries(files)) await ensure(name, expected);
	// Anything else here would ship too (the whole directory is traced).
	for (const name of fs.readdirSync(dir)) {
		if (name in files) continue;
		fs.rmSync(path.join(dir, name), { recursive: true, force: true });
		console.log(`[setup-pyodide] removed ${name} (not part of ${PYODIDE_VERSION})`);
	}
	const bytes = Object.keys(files).reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
	console.log(`[setup-pyodide] vendor/pyodide ready: Pyodide ${PYODIDE_VERSION}, ${Object.keys(files).length} files, ${(bytes / 1e6).toFixed(1)} MB${fetched ? ` (${fetched} from ${source})` : ""}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const at = args.indexOf("--from");
	if (at >= 0 && !args[at + 1]) throw new Error("--from requires a directory");
	const baseUrl = process.env.PYODIDE_BASE_URL || DEFAULT_BASE_URL;
	setup({
		dir: path.resolve(import.meta.dirname, "..", "vendor", "pyodide"),
		from: at >= 0 ? path.resolve(args[at + 1]) : undefined,
		baseUrl: baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
	}).catch((error) => {
		console.error(`[setup-pyodide] FAILED: ${error.message}`);
		process.exitCode = 1;
	});
}
