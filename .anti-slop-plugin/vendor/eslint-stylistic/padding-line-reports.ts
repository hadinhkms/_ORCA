import type { Context as RuleContext } from "@oxlint/plugins";

import { isTokenOnSameLine } from "./padding-line-ast.ts";
import {
	getActualLastToken,
	getReportLoc,
	PADDING_LINE_SEQUENCE,
	replacerToRemovePaddingLines,
	type ASTNode,
	type Token,
} from "./padding-line-matchers.ts";

function verifyForAny(): void {}

function verifyForNever(
	context: RuleContext,
	_: ASTNode,
	nextNode: ASTNode,
	paddingLines: [Token, Token][],
): void {
	if (paddingLines.length === 0) {
		return;
	}

	context.report({
		node: nextNode,
		messageId: "unexpectedBlankLine",
		loc: getReportLoc(nextNode, context.sourceCode),
		fix(fixer) {
			if (paddingLines.length >= 2) {
				return null;
			}
			const paddingPair = paddingLines[0];
			if (paddingPair === undefined) {
				throw new Error("Padding rule invariant: reported padding pair is missing");
			}
			const [prevToken, nextToken] = paddingPair;
			const start = prevToken.range[1];
			const end = nextToken.range[0];
			const text = context.sourceCode.text
				.slice(start, end)
				.replace(PADDING_LINE_SEQUENCE, replacerToRemovePaddingLines);
			return fixer.replaceTextRange([start, end], text);
		},
	});
}

function verifyForAlways(
	context: RuleContext,
	prevNode: ASTNode,
	nextNode: ASTNode,
	paddingLines: [Token, Token][],
): void {
	if (paddingLines.length > 0) {
		return;
	}

	context.report({
		node: nextNode,
		messageId: "expectedBlankLine",
		loc: getReportLoc(nextNode, context.sourceCode),
		fix(fixer) {
			const sourceCode = context.sourceCode;
			let prevToken = getActualLastToken(prevNode, sourceCode);
			if (prevToken === null) {
				throw new Error("Padding rule invariant: previous statement has no final token");
			}
			const nextToken =
				sourceCode.getFirstTokenBetween(prevToken, nextNode, {
					includeComments: true,
					filter(token) {
						if (isTokenOnSameLine(prevToken, token)) {
							prevToken = token;
							return false;
						}
						return true;
					},
				}) ?? nextNode;
			const insertText = isTokenOnSameLine(prevToken, nextToken) ? "\n\n" : "\n";
			return fixer.insertTextAfter(prevToken, insertText);
		},
	});
}

export const PaddingTypes = {
	any: { verify: verifyForAny },
	never: { verify: verifyForNever },
	always: { verify: verifyForAlways },
};
