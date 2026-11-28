/** The shared ML/math macro table (src/core/tex-macros.ts) through every
 * consumer: transcript KaTeX, the tool-content recovery probes, and Temml
 * diagram labels. Compact version of the plan's 171-snippet validation corpus. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import katex from "katex";
import temml from "temml";
import { MessageResponse, ToolContentResponse } from "../components/ai-elements/message.tsx";
import { TEMML_MACROS, renderMermaid } from "../components/mermaid-render.ts";
import { canParseTex, knownTexCommand } from "../src/core/content-reader.ts";
import { texMacros } from "../src/core/tex-macros.ts";

(globalThis as Record<string, unknown>).React = React;
const tex = String.raw;
const surfaces = {
	message: (source: string) => <MessageResponse mode="static">{source}</MessageResponse>,
	streaming: (source: string) => <MessageResponse>{source}</MessageResponse>,
	tool: (source: string) => <ToolContentResponse mode="static">{source}</ToolContentResponse>,
};
const warnings: string[] = [];
type Formula = { error: boolean; text: string; tex: string | null; html: string };
function formulas(element: React.ReactElement): Formula[] {
	const warn = console.warn;
	console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
	let markup: string;
	try { markup = renderToStaticMarkup(element); } finally { console.warn = warn; }
	const { document } = parseHTML(`<html><body>${markup}</body></html>`);
	return [...document.querySelectorAll(".katex, .katex-error")].map((node: Element) => {
		const body = node.querySelector(".katex-html") ?? node;
		const html = body.innerHTML;
		// Text as the reader sees it: \vphantom content is transparent.
		for (const phantom of body.querySelectorAll('[style*="color:transparent"]')) phantom.remove();
		return {
			error: node.classList.contains("katex-error") || [...node.querySelectorAll("span[style]")].some((span: Element) => (span.getAttribute("style") ?? "").includes("muted-foreground")),
			text: (body.textContent ?? "").replace(/[​\s]+/g, ""),
			tex: node.getAttribute("data-tex"),
			html,
		};
	});
}
const markdown = (source: string, display: boolean) => display ? `$$\n${source}\n$$` : `$${source}$`;

describe("shared ML macros on every transcript surface", () => {
	// [TeX, display, rendered text (zero-width/space-free), when it pins the meaning]
	const corpus: Array<[string, boolean, string?]> = [
		[tex`\E_{x\sim p}[f(x)]`, false],
		[tex`\Var(X)+\Cov(X,Y)`, false, "Var(X)+Cov(X,Y)"],
		[tex`\KL(p\,\|\,q)`, false],
		[tex`\softmax(z)_i=\frac{e^{z_i}}{\sum_j e^{z_j}}`, false],
		[tex`\sigmoid(x)`, false, "sigmoid(x)"],
		[tex`\relu(x)=\max(0,x)`, false, "ReLU(x)=max(0,x)"],
		[tex`\diag(x)\rank(A)\sgn(x)\tr(A)\Tr(A)`, false, "diag(x)rank(A)sgn(x)tr(A)Tr(A)"],
		[tex`X\indep Y`, false, "X⊥⊥Y"],
		[tex`\N,\Z,\Q,\R,\C`, false],
		[tex`a_1,\hdots,a_n`, false, "a1,…,an"],
		[tex`\textrm{a}\mbox{b}`, false, "ab"],
		[tex`\norm{x}_2`, false, "∥x∥2"],
		[tex`\norm*{\frac{a}{b}}`, false],
		[tex`\norm[\Bigg]{\sum_i x_i}`, true],
		[tex`\abs{x}+\abs*{\frac12}+\abs[\big]{y}`, false],
		[tex`\DeclareMathOperator{\Tr}{Tr}\Tr(A)`, false, "Tr(A)"],
		[tex`\DeclareMathOperator{\sgn}{signum}\sgn(x)`, false, "signum(x)"],
		[tex`\DeclareMathOperator{\logit}{logit}\logit(p)`, false, "logit(p)"],
		[tex`\DeclareMathOperator*{\argmax}{arg\,max}\argmax_x f(x)`, true],
		[tex`\newcommand*{\vx}{\mathbf{x}}\vx^\top\vx`, false],
		[tex`x^2 \label{eq:circle}`, true, "x2"],
		[tex`\begin{align} a&=b \label{x}\\ c&=d \end{align}`, true],
		[tex`\newcommand{\R}{\mathbb{R}} x\in\R`, false],
		[tex`\newcommand{\norm}[1]{\|#1\|_2}\norm{x}`, false, "∥x∥2"],
		[tex`\newcommand{\pair}[2]{(#1,#2)}\pair{a}{b}`, false, "(a,b)"],
		[tex`\newcommand\vx{\mathbf{x}}\vx^\top\vx`, false],
		[tex`\1_{y=k}`, false, "𝟙y=k"],
		[tex`\mathbb{1}_{\{x>0\}}`, false, "𝟙{x>0}"],
		[tex`\mathbbm{1}+\mathds{1}+\mathbb{ 1 }+\mathbb1`, false, "𝟙+𝟙+𝟙+𝟙"],
		[tex`\mathbbm{R}^n\times\mathds{N}\times\mathbb{12}`, false, "Rn×N×12"],
		[tex`\text{损失函数} L(\theta),\ x\in 集合`, false],
		[tex`a\\b`, true],
	];
	for (const [source, display, text] of corpus) it(`renders ${JSON.stringify(source)}`, () => {
		for (const [name, surface] of Object.entries(surfaces)) {
			const [formula, ...rest] = formulas(surface(markdown(source, display)));
			assert.equal(rest.length, 0, name);
			assert.equal(formula?.error, false, `${name}: ${formula?.text}`);
			assert.equal(formula.tex, source, `${name}: data-tex keeps the authored source`);
			if (text) assert.equal(formula.text, text, name);
		}
		assert.equal(canParseTex(source, display), true, "the recovery probe agrees");
	});

	it("follows mathtools paired-delimiter forms exactly", () => {
		const html = (source: string) => formulas(surfaces.message(`$${source}$`))[0]!.html;
		for (const [open, close, name] of [[tex`\lVert`, tex`\rVert`, "norm"], [tex`\lvert`, tex`\rvert`, "abs"]] as const) {
			assert.equal(html(`\\${name}{x}`), html(`${open} x${close}`));
			assert.equal(html(`\\${name}*{x}`), html(`\\left${open} x\\right${close}`));
			assert.equal(html(`\\${name} *{x}`), html(`\\left${open} x\\right${close}`));
			for (const size of [tex`\big`, tex`\Big`, tex`\bigg`, tex`\Bigg`]) {
				assert.equal(html(`\\${name}[${size}]{x}`), html(`${size}l${open} x${size}r${close}`), size);
			}
		}
	});

	it("shows every indicator spelling as 𝟙, and an author's definition wins over a preset", () => {
		const one = formulas(surfaces.message("$\\1$"))[0]!;
		assert.equal(one.text, "\u{1D7D9}");
		for (const spelling of [tex`\mathbb{1}`, tex`\mathbbm{1}`, tex`\mathds{1}`]) {
			const formula = formulas(surfaces.message(`$${spelling}$`))[0]!;
			assert.equal(formula.html, one.html, spelling);
			assert.equal(formula.tex, spelling, "display only: the source keeps its spelling");
		}
		const authored = formulas(surfaces.message(tex`$\newcommand{\E}{\mathcal{E}}\E$`))[0]!;
		assert.match(authored.html, /mathcal/);
		assert.doesNotMatch(authored.html, /mathbb/);
	});

	it("lays 𝟙 out as one atom with the box of a 1, so a clipped preview or an accent cannot lose it", () => {
		// KaTeX has no metrics for 𝟙: a bare glyph gets a zero-height box.
		const strut = (source: string) => /katex-strut" style="([^"]*)"/.exec(formulas(surfaces.message(`$${source}$`))[0]!.html)?.[1];
		assert.equal(strut(tex`\1`), strut("1"));
		assert.equal(strut(tex`\hat{\mathbb{1}}`), strut(tex`\hat{1}`));
		const script = parseHTML(`<html><body>${formulas(surfaces.message(tex`$a_\1$`))[0]!.html}</body></html>`).document.querySelector(".msupsub");
		assert.match(script?.textContent ?? "", /\u{1D7D9}/u, "a subscript takes the whole indicator");
	});

	it("leaves builtins the table shadows (\\mathbb, \\newcommand) byte-identical", () => {
		for (const source of [tex`\mathbb{R}^n+\mathbb{Z}+\mathbb{E}`, tex`\Bbb{N}`, tex`\newcommand{\vx}{\mathbf{x}}\vx`, tex`\renewcommand{\R}{\mathbb{Q}}\R`, tex`\operatorname*{arg\,min}_x f`]) {
			const render = (macros?: ReturnType<typeof texMacros>) => katex.renderToString(source, { output: "html", throwOnError: true, macros });
			assert.equal(render(texMacros()), render(), source);
		}
	});

	it("supports the star forms: \\DeclareMathOperator* puts limits below, \\newcommand* is \\newcommand", () => {
		// Owner decision (Phase 1 follow-up): these were pinned as visible errors in v1.
		const html = (source: string) => katex.renderToString(source, { output: "html", displayMode: true, throwOnError: true, macros: texMacros() });
		const declared = html(tex`\DeclareMathOperator*{\argmax}{arg\,max}\argmax_x f`);
		assert.equal(declared, html(tex`\operatorname*{arg\,max}_x f`));
		assert.notEqual(declared, html(tex`\DeclareMathOperator{\argmax}{arg\,max}\argmax_x f`), "the star is what moves the limits");
		for (const [starred, plain] of [
			[tex`\newcommand*{\pair}[2]{(#1,#2)}\pair{a}{b}`, tex`\newcommand{\pair}[2]{(#1,#2)}\pair{a}{b}`],
			[tex`\newcommand*{\E}{\mathcal{E}}\E`, tex`\mathcal{E}`],
			[tex`\newcommand *{\R}{\mathbb{Q}}\R`, tex`\mathbb{Q}`],
		]) assert.equal(html(starred!), html(plain!), starred);
	});

	it("keeps unsupported forms visible errors, never silent misrenders", () => {
		for (const source of [tex`\dv{f}{x}`, tex`\pdv{f}{x}{y}`, tex`\dv[2]{f}{x}`, tex`\newcommand*{x}{y}x`]) {
			for (const [name, surface] of Object.entries(surfaces)) {
				assert.ok(formulas(surface(`$${source}$`)).some(formula => formula.error), `${name}: ${source}`);
			}
			assert.equal(canParseTex(source, false), false, source);
		}
	});

	it("renders without LaTeX-strictness console warnings", () => {
		formulas(surfaces.message(tex`CJK in math: $x\in 集合$`));
		formulas(surfaces.message("$$\na\\\\b\n$$"));
		assert.deepEqual(warnings.filter(warning => warning.includes("LaTeX-incompatible")), []);
	});
});

describe("tool-content recovery knows the shared macros", () => {
	it("no longer decodes a correctly written \\norm pair into a newline", () => {
		const [x, y, ...rest] = formulas(<ToolContentResponse>{"$\\norm{x}$ and $\\norm{y}$"}</ToolContentResponse>);
		assert.deepEqual([x?.text, y?.text, rest.length], ["∥x∥", "∥y∥", 0]);
		assert.deepEqual([x?.error, y?.error], [false, false]);
	});
	it("reports every table name as a known command", () => {
		for (const name of Object.keys(texMacros()).map(key => key.slice(1)).filter(key => /^[A-Za-z]+$/.test(key))) {
			assert.equal(knownTexCommand(name), true, name);
		}
	});
});

describe("each render and probe gets its own macro table", () => {
	it("does not leak \\gdef into the next formula, block or message", () => {
		for (const [name, surface] of Object.entries(surfaces)) {
			const [first, second] = formulas(surface(tex`$\gdef\leak{L}\leak$ and $\leak$`));
			assert.deepEqual([first?.error, first?.text, second?.error], [false, "L", true], name);
		}
		formulas(surfaces.streaming(tex`$\gdef\leaknext{L}\leaknext$`));
		assert.equal(formulas(surfaces.streaming(tex`$\leaknext$`))[0]?.error, true);
	});
	it("does not leak a probed \\gdef into the cached command probe", () => {
		canParseTex(tex`\gdef\nprobeleak{}`, false);
		assert.equal(knownTexCommand("nprobeleak"), false);
	});
	it("does not leak \\gdef from one diagram label into the next", () => {
		const svg = renderMermaid(String.raw`flowchart LR
A["$$\gdef\leak{L}\leak$$"] --> B["$$\leak$$"]`).svg ?? "";
		assert.equal(svg.match(/class="pele-math"/g)?.length, 1, "only the defining label typesets");
		assert.ok(svg.includes(tex`$$\leak$$`), "the second label falls back to its literal text");
	});
	it("hands out copies: the master table never gains a key", () => {
		const names = Object.keys(texMacros());
		assert.notEqual(texMacros(), texMacros());
		assert.deepEqual(Object.keys(texMacros()), names);
		assert.ok(Object.isFrozen(TEMML_MACROS));
		assert.ok(!Object.keys(TEMML_MACROS).some(name => /leak/.test(name)));
	});
});

describe("diagram labels (Temml) take only the shared macros Temml lacks", () => {
	it("passes exactly the names Temml has no command for", () => {
		for (const name of Object.keys(texMacros())) {
			let message = "";
			try { temml.renderToString(name, { throwOnError: true }); } catch (error) { message = String(error); }
			const native = !/Unsupported function name|Undefined control sequence/.test(message);
			assert.equal(name in TEMML_MACROS, !native, `${name} (Temml native: ${native})`);
		}
	});
	it("typesets a label with every macro it passes", () => {
		const usage: Record<string, string> = {
			"\\E": tex`\E[X]`, "\\Var": tex`\Var(X)`, "\\Cov": tex`\Cov(X,Y)`, "\\KL": tex`\KL(p\|q)`,
			"\\softmax": tex`\softmax(z)_i`, "\\sigmoid": tex`\sigmoid(x)`, "\\relu": tex`\relu(x)`, "\\diag": tex`\diag(x)`,
			"\\indep": tex`X\indep Y`, "\\Q": tex`\Q`, "\\C": tex`\C`, "\\hdots": tex`a_1,\hdots,a_n`, "\\mbox": tex`x\mbox{ if }y`,
			"\\DeclareMathOperator": tex`\DeclareMathOperator{\logit}{logit}\logit(p)`,
			"\\mathbbm": tex`\mathbbm{R}`, "\\mathds": tex`\mathds{1}`, "\\1": tex`\1_{y=k}`,
		};
		assert.deepEqual(Object.keys(usage).sort(), Object.keys(TEMML_MACROS).sort());
		const label = (math: string) => renderMermaid(`flowchart LR\nA["$$${math}$$"]`).svg ?? "";
		for (const math of [...Object.values(usage), tex`\DeclareMathOperator{\Tr}{Tr}\Tr(A)`, tex`\DeclareMathOperator*{\argmax}{arg\,max}\argmax_x f`]) {
			assert.ok(label(math).includes('class="pele-math"'), math);
		}
		assert.ok(label(usage["\\1"]!).includes("\u{1D7D9}"));
		assert.ok(label(usage["\\mathbbm"]!).includes("ℝ"));
	});
	it("gives the passed \\DeclareMathOperator its star form (owner decision)", () => {
		const mathml = (source: string) => temml.renderToString(source, { displayMode: true, throwOnError: true, macros: { ...TEMML_MACROS } });
		const declared = mathml(tex`\DeclareMathOperator*{\argmax}{arg\,max}\argmax_x f`);
		assert.equal(declared, mathml(tex`\operatorname*{arg\,max}_x f`));
		assert.notEqual(declared, mathml(tex`\DeclareMathOperator{\argmax}{arg\,max}\argmax_x f`));
	});
});

it("restarts equation numbers in each rendered Markdown block", () => {
	const css = readFileSync("app/globals.css", "utf8");
	assert.match(css, /\n\.lh-prose \{\n\tcounter-reset: katexEqnNo mmlEqnNo;\n\}/);
});
