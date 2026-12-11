import type {
	Comment,
	ESTree,
	SourceCode,
	Token as SyntaxToken,
	Location,
} from "@oxlint/plugins";
import type { SelectorOption, StatementOption } from "./padding-line-options.d.ts";

import {
	isClosingBraceToken,
	isFunction,
	isNotSemicolonToken,
	isParenthesized,
	isSemicolonToken,
	isSingleLine,
	isTokenOnSameLine,
	isTopLevelExpressionStatement,
	LINEBREAKS,
	skipChainExpression,
} from "./padding-line-ast.ts";

export type ASTNode = ESTree.Node;
export type Token = SyntaxToken | Comment;
type NodeTest = (node: ASTNode, sourceCode: SourceCode) => boolean;

export type NodeTestObject = {
	test: NodeTest;
};

const LT = `[${Array.from(LINEBREAKS).join("")}]`;
export const PADDING_LINE_SEQUENCE = new RegExp(String.raw`^(\s*?${LT})\s*${LT}(\s*;?)$`, "u");

const CJS_EXPORT = /^(?:module\s*\.\s*)?exports(?:\s*\.|\s*\[|$)/u;
const CJS_IMPORT = /^require\(/u;
export function isSelectorOption(
	option: StatementOption,
): option is SelectorOption {
	return typeof option === "object" && !Array.isArray(option);
}

function newKeywordTester(type: string | string[], keyword: string): NodeTestObject {
	return {
		test(node, sourceCode): boolean {
			const isSameKeyword = sourceCode.getFirstToken(node)?.value === keyword;
			const isSameType = Array.isArray(type) ? type.includes(node.type) : type === node.type;
			return isSameKeyword && isSameType;
		},
	};
}

function newNodeTypeTester(type: string): NodeTestObject {
	return {
		test: (node): boolean => node.type === type,
	};
}

function isIIFEStatement(node: ASTNode): boolean {
	if (node.type === "ExpressionStatement") {
		let expression = skipChainExpression(node.expression);
		if (expression.type === "UnaryExpression") {
			expression = skipChainExpression(expression.argument);
		}

		if (expression.type === "CallExpression") {
			let node: ASTNode = expression.callee;
			while (node.type === "SequenceExpression") {
				const lastExpression = node.expressions.at(-1);
				if (lastExpression === undefined) {
					throw new Error("Padding rule invariant: sequence expression is empty");
				}
				node = lastExpression;
			}

			return isFunction(node);
		}
	}
	return false;
}

function isCJSRequire(node: ASTNode): boolean {
	if (node.type !== "VariableDeclaration") {
		return false;
	}
	const declaration = node.declarations[0];
	if (declaration?.init === null || declaration?.init === undefined) {
		return false;
	}
	let call = declaration.init;
	while (call.type === "MemberExpression") {
		call = call.object;
	}
	return (
		call.type === "CallExpression" &&
		call.callee.type === "Identifier" &&
		call.callee.name === "require"
	);
}

function isBlockLikeStatement(node: ASTNode, sourceCode: SourceCode): boolean {
	if (node.type === "DoWhileStatement" && node.body.type === "BlockStatement") {
		return true;
	}
	if (isIIFEStatement(node)) {
		return true;
	}
	const lastToken = sourceCode.getLastToken(node, isNotSemicolonToken);
	const belongingNode =
		lastToken && isClosingBraceToken(lastToken)
			? sourceCode.getNodeByRangeIndex(lastToken.range[0])
			: null;

	return (
		!!belongingNode &&
		(belongingNode.type === "BlockStatement" || belongingNode.type === "SwitchStatement")
	);
}

function isDirective(node: ASTNode, sourceCode: SourceCode): boolean {
	return (
		isTopLevelExpressionStatement(node) &&
		node.expression.type === "Literal" &&
		typeof node.expression.value === "string" &&
		!isParenthesized(node.expression, sourceCode)
	);
}

function isDirectivePrologue(node: ASTNode, sourceCode: SourceCode): boolean {
	if (
		isDirective(node, sourceCode) &&
		node.parent &&
		"body" in node.parent &&
		Array.isArray(node.parent.body)
	) {
		for (const sibling of node.parent.body) {
			if (sibling === node) {
				break;
			}
			if (!isDirective(sibling, sourceCode)) {
				return false;
			}
		}
		return true;
	}
	return false;
}

function isCJSExport(node: ASTNode): boolean {
	if (node.type !== "ExpressionStatement" || node.expression.type !== "AssignmentExpression") {
		return false;
	}
	let left = node.expression.left;
	if (left.type !== "MemberExpression") {
		return false;
	}
	while (left.object.type === "MemberExpression") {
		left = left.object;
	}
	return (
		left.object.type === "Identifier" &&
		(left.object.name === "exports" ||
			(left.object.name === "module" &&
				left.property.type === "Identifier" &&
				left.property.name === "exports"))
	);
}

function isExpression(node: ASTNode, sourceCode: SourceCode): boolean {
	return node.type === "ExpressionStatement" && !isDirectivePrologue(node, sourceCode);
}

export function getActualLastToken(node: ASTNode, sourceCode: SourceCode): Token | null {
	const semiToken = sourceCode.getLastToken(node);
	if (semiToken === null) {
		return null;
	}
	const prevToken = sourceCode.getTokenBefore(semiToken);
	const nextToken = sourceCode.getTokenAfter(semiToken);
	const isSemicolonLessStyle =
		prevToken &&
		nextToken &&
		prevToken.range[0] >= node.range[0] &&
		isSemicolonToken(semiToken) &&
		!isTokenOnSameLine(prevToken, semiToken) &&
		isTokenOnSameLine(semiToken, nextToken);

	return isSemicolonLessStyle ? prevToken : semiToken;
}

export function replacerToRemovePaddingLines(
	_: string,
	trailingSpaces: string,
	indentSpaces: string,
): string {
	return trailingSpaces + indentSpaces;
}

export function getReportLoc(node: ASTNode, sourceCode: SourceCode): Location {
	if (isSingleLine(node)) {
		return node.loc;
	}
	const line = node.loc.start.line;
	const sourceLine = sourceCode.lines[line - 1];
	if (sourceLine === undefined) {
		throw new Error("Padding rule invariant: statement source line is missing");
	}
	return {
		start: node.loc.start,
		end: { line, column: sourceLine.length },
	};
}

const MaybeMultilineStatementType: Record<string, NodeTestObject> = {
	"block-like": { test: isBlockLikeStatement },
	expression: { test: isExpression },
	return: newKeywordTester("ReturnStatement", "return"),
	export: newKeywordTester(
		["ExportAllDeclaration", "ExportDefaultDeclaration", "ExportNamedDeclaration"],
		"export",
	),
	var: newKeywordTester("VariableDeclaration", "var"),
	let: newKeywordTester("VariableDeclaration", "let"),
	const: newKeywordTester("VariableDeclaration", "const"),
	using: {
		test: (node) =>
			node.type === "VariableDeclaration" &&
			(node.kind === "using" || node.kind === "await using"),
	},
	type: newKeywordTester("TSTypeAliasDeclaration", "type"),
};

export const StatementTypes: Record<string, NodeTestObject> = {
	"*": { test: (): boolean => true },
	exports: { test: isCJSExport },
	require: { test: isCJSRequire },
	directive: { test: isDirectivePrologue },
	iife: { test: isIIFEStatement },
	block: newNodeTypeTester("BlockStatement"),
	empty: newNodeTypeTester("EmptyStatement"),
	function: newNodeTypeTester("FunctionDeclaration"),
	"ts-method": newNodeTypeTester("TSMethodSignature"),
	break: newKeywordTester("BreakStatement", "break"),
	case: newKeywordTester("SwitchCase", "case"),
	class: newKeywordTester("ClassDeclaration", "class"),
	continue: newKeywordTester("ContinueStatement", "continue"),
	debugger: newKeywordTester("DebuggerStatement", "debugger"),
	default: newKeywordTester(["SwitchCase", "ExportDefaultDeclaration"], "default"),
	do: newKeywordTester("DoWhileStatement", "do"),
	for: newKeywordTester(["ForStatement", "ForInStatement", "ForOfStatement"], "for"),
	if: newKeywordTester("IfStatement", "if"),
	import: newKeywordTester("ImportDeclaration", "import"),
	switch: newKeywordTester("SwitchStatement", "switch"),
	throw: newKeywordTester("ThrowStatement", "throw"),
	try: newKeywordTester("TryStatement", "try"),
	while: newKeywordTester(["WhileStatement", "DoWhileStatement"], "while"),
	with: newKeywordTester("WithStatement", "with"),
	"cjs-export": {
		test: (node, sourceCode) =>
			node.type === "ExpressionStatement" &&
			node.expression.type === "AssignmentExpression" &&
			CJS_EXPORT.test(sourceCode.getText(node.expression.left)),
	},
	"cjs-import": {
		test: (node, sourceCode) =>
			node.type === "VariableDeclaration" &&
			node.declarations.length > 0 &&
			node.declarations[0]?.init != null &&
			CJS_IMPORT.test(sourceCode.getText(node.declarations[0].init)),
	},
	enum: newKeywordTester("TSEnumDeclaration", "enum"),
	interface: newKeywordTester("TSInterfaceDeclaration", "interface"),
	"function-overload": newNodeTypeTester("TSDeclareFunction"),
	...Object.fromEntries(
		Object.entries(MaybeMultilineStatementType).flatMap(([key, value]) => [
			[key, value],
			[
				`singleline-${key}`,
				{
					...value,
					test: (node, sourceCode) => value.test(node, sourceCode) && isSingleLine(node),
				},
			],
			[
				`multiline-${key}`,
				{
					...value,
					test: (node, sourceCode) => value.test(node, sourceCode) && !isSingleLine(node),
				},
			],
		]),
	),
};
