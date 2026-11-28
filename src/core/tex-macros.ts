/** THE shared TeX macro table for ML/math notation (docs/ml-math-plan.md §1.1),
 * used by transcript KaTeX, the recovery probes and diagram-label Temml.
 * KaTeX and Temml write \gdef into the table they are given, so every render
 * or probe takes its own copy from texMacros(); never pass a shared object. */

type Token = { text: string };
/** The part of the KaTeX/Temml macro expander that function macros use. */
type MacroContext = {
	future(): Token;
	popToken(): Token;
	consumeSpaces(): void;
	consumeArg(delims?: string[]): { tokens: Token[] };
	consumeArgs(count: number): Token[][];
	isDefined(name: string): boolean;
};
type Macro = string | ((context: MacroContext) => string);

/** Argument tokens come back in stack (reversed) order. */
const tokenText = (tokens: Token[]) => tokens.map(token => token.text).reverse().join("").trim();

/** Consume `text` if it is the next token, after any spaces. */
function take(context: MacroContext, text: string): boolean {
	context.consumeSpaces();
	if (context.future().text !== text) return false;
	context.popToken();
	return true;
}

/** Author wins: defining a name that already exists (a preset here, or a
 * KaTeX builtin such as \R) redefines it; a new name is simply defined. */
function define(context: MacroContext): string {
	const name = tokenText(context.consumeArgs(1)[0]!);
	// A name that is not a control sequence stays a visible error.
	if (!name.startsWith("\\")) throw new Error(`Expected a command name, got "${name}"`);
	return `${context.isDefined(name) ? "\\renewcommand" : "\\providecommand"}{${name}}`;
}

/** mathtools \DeclarePairedDelimiter: \norm{x} keeps the natural size,
 * \norm*{x} grows with its content, \norm[\big]{x} is \bigl…\bigr. */
function pairedDelimiter(open: string, close: string) {
	return (context: MacroContext) => {
		if (take(context, "*")) return `\\left${open}#1\\right${close}`;
		if (!take(context, "[")) return `${open}#1${close}`;
		const size = tokenText(context.consumeArg(["]"]).tokens);
		return /^\\[bB]igg?$/.test(size) ? `${size}l${open}#1${size}r${close}` : `${open}#1${close}`;
	};
}

/** KaTeX's fonts have no double-struck digits, so its \mathbb{1} prints a
 * plain 1. The indicator renders as U+1D7D9 (𝟙, system font fallback) with
 * the height of a 1: KaTeX has no metrics for 𝟙 and gives it a zero box, which
 * clipped containers (the question preview) cut off and accents collide with.
 * Any other argument goes to the builtin through its alias \Bbb. */
const INDICATOR = "{\\vphantom{1}\u{1D7D9}}";
function blackboard(context: MacroContext): string {
	if (take(context, "1")) return INDICATOR;
	if (!take(context, "{")) return "\\Bbb";
	if (!take(context, "1")) return "\\Bbb{";
	return take(context, "}") ? INDICATOR : "\\Bbb{1";
}

const TEX_MACROS: Readonly<Record<string, Macro>> = {
	"\\E": "\\mathbb{E}",
	"\\Var": "\\operatorname{Var}",
	"\\Cov": "\\operatorname{Cov}",
	"\\KL": "\\operatorname{KL}",
	"\\softmax": "\\operatorname{softmax}",
	"\\sigmoid": "\\operatorname{sigmoid}",
	"\\relu": "\\operatorname{ReLU}",
	"\\diag": "\\operatorname{diag}",
	"\\rank": "\\operatorname{rank}",
	"\\sgn": "\\operatorname{sgn}",
	"\\tr": "\\operatorname{tr}",
	"\\Tr": "\\operatorname{Tr}",
	"\\indep": "\\perp\\!\\!\\!\\perp",
	"\\Q": "\\mathbb{Q}",
	"\\C": "\\mathbb{C}",
	"\\hdots": "\\dots",
	"\\mbox": "\\text",
	"\\norm": pairedDelimiter("\\lVert", "\\rVert"),
	"\\abs": pairedDelimiter("\\lvert", "\\rvert"),
	// Star forms (owner decision): \newcommand* is \newcommand, and
	// \DeclareMathOperator* sets its limits below in display.
	"\\newcommand": context => { take(context, "*"); return define(context); },
	"\\DeclareMathOperator": context => {
		const operator = take(context, "*") ? "\\operatorname*" : "\\operatorname";
		return `${define(context)}{${operator}{#1}}`;
	},
	"\\label": context => { context.consumeArgs(1); return ""; },
	"\\mathbb": blackboard,
	"\\mathbbm": "\\mathbb",
	"\\mathds": "\\mathbb",
	"\\1": "\\mathbb{1}",
};

/** A fresh copy for ONE render or probe call. */
export function texMacros(): Record<string, Macro> {
	return { ...TEX_MACROS };
}
