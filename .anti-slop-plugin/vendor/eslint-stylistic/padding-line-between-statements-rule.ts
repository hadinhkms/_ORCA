import type { CreateRule } from "@oxlint/plugins";

import { isSingleLine } from "./padding-line-ast.ts";
import {
	getActualLastToken,
	isSelectorOption,
	StatementTypes,
	type ASTNode,
	type Token,
} from "./padding-line-matchers.ts";
import { PaddingTypes } from "./padding-line-reports.ts";
import type { RuleOptions, StatementOption } from "./padding-line-options.d.ts";

/** Build the vendored padding rule with caller-owned, typed policy options. */
export default function createPaddingLineRule(options: RuleOptions): CreateRule {
	return {
		meta: {
			type: "layout",
			docs: {
				description: "Require or disallow padding lines between statements",
			},
			fixable: "whitespace",
			hasSuggestions: false,
			schema: {
				$defs: {
					paddingType: {
						type: "string",
						enum: Object.keys(PaddingTypes),
					},
					statementType: {
						type: "string",
						enum: Object.keys(StatementTypes),
					},
					selectorOption: {
						type: "object",
						properties: {
							selector: {
								type: "string",
							},
							lineMode: {
								type: "string",
								enum: ["any", "singleline", "multiline"],
							},
						},
						required: ["selector"],
						additionalProperties: false,
					},
					statementMatcher: {
						anyOf: [
							{ $ref: "#/$defs/statementType" },
							{ $ref: "#/$defs/selectorOption" },
						],
					},
					statementOption: {
						anyOf: [
							{ $ref: "#/$defs/statementMatcher" },
							{
								type: "array",
								items: { $ref: "#/$defs/statementMatcher" },
								minItems: 1,
								uniqueItems: true,
								additionalItems: false,
							},
						],
					},
				},
				type: "array",
				additionalItems: false,
				items: {
					type: "object",
					properties: {
						blankLine: { $ref: "#/$defs/paddingType" },
						prev: { $ref: "#/$defs/statementOption" },
						next: { $ref: "#/$defs/statementOption" },
					},
					additionalProperties: false,
					required: ["blankLine", "prev", "next"],
				},
			},
			messages: {
				unexpectedBlankLine: "Unexpected blank line before this statement.",
				expectedBlankLine: "Expected blank line before this statement.",
			},
		},
		create(context) {
			const sourceCode = context.sourceCode;
			const selectorMatchedNodes = new Map<string, Set<ASTNode>>();
			const pendingPairs: { prevNode: ASTNode; nextNode: ASTNode }[] = [];

			function collectSelectorOption(option: StatementOption): void {
				if (Array.isArray(option)) {
					for (const item of option) {
						collectSelectorOption(item);
					}
					return;
				}
				if (!isSelectorOption(option)) {
					return;
				}
				selectorMatchedNodes.set(option.selector, new Set());
			}

			for (const configure of options) {
				collectSelectorOption(configure.prev);
				collectSelectorOption(configure.next);
			}

			type Scope = {
				upper: Scope;
				prevNode: ASTNode | null;
			} | null;

			let scopeInfo: Scope = null;

			function enterScope(): void {
				scopeInfo = {
					upper: scopeInfo,
					prevNode: null,
				};
			}

			function exitScope(): void {
				if (scopeInfo) {
					scopeInfo = scopeInfo.upper;
				}
			}

			function match(node: ASTNode, type: StatementOption): boolean {
				let innerStatementNode = node;
				while (innerStatementNode.type === "LabeledStatement") {
					innerStatementNode = innerStatementNode.body;
				}
				if (Array.isArray(type)) {
					return type.some(match.bind(null, innerStatementNode));
				}
				if (isSelectorOption(type)) {
					const matchedNodes = selectorMatchedNodes.get(type.selector);
					if (!matchedNodes?.has(innerStatementNode)) {
						return false;
					}
					const lineMode = type.lineMode;
					if (lineMode === "singleline") {
						return isSingleLine(innerStatementNode);
					}
					if (lineMode === "multiline") {
						return !isSingleLine(innerStatementNode);
					}
					return true;
				}
				const statementType = StatementTypes[type];
				if (statementType === undefined) {
					throw new Error(`Padding rule invariant: unsupported statement type ${type}`);
				}
				return statementType.test(innerStatementNode, sourceCode);
			}

			function getPaddingType(
				prevNode: ASTNode,
				nextNode: ASTNode,
			): (typeof PaddingTypes)[keyof typeof PaddingTypes] {
				for (let i = options.length - 1; i >= 0; --i) {
					const configure = options[i];
					if (configure === undefined) {
						throw new Error("Padding rule invariant: configuration entry is missing");
					}
					if (match(prevNode, configure.prev) && match(nextNode, configure.next)) {
						return PaddingTypes[configure.blankLine];
					}
				}
				return PaddingTypes.any;
			}

			function getPaddingLineSequences(
				prevNode: ASTNode,
				nextNode: ASTNode,
			): [Token, Token][] {
				const pairs: [Token, Token][] = [];
				let prevToken = getActualLastToken(prevNode, sourceCode);
				if (prevToken === null) {
					throw new Error("Padding rule invariant: previous statement has no final token");
				}
				if (nextNode.loc.start.line - prevToken.loc.end.line >= 2) {
					do {
						const token = sourceCode.getTokenAfter(prevToken, {
							includeComments: true,
						});
						if (token === null) {
							throw new Error("Padding rule invariant: token after statement is missing");
						}
						if (token.loc.start.line - prevToken.loc.end.line >= 2) {
							pairs.push([prevToken, token]);
						}
						prevToken = token;
					} while (prevToken.range[0] < nextNode.range[0]);
				}
				return pairs;
			}

			function verify(node: ASTNode): void {
				if (
					!node.parent ||
					![
						"BlockStatement",
						"Program",
						"StaticBlock",
						"SwitchCase",
						"SwitchStatement",
						"TSInterfaceBody",
						"TSModuleBlock",
						"TSTypeLiteral",
					].includes(node.parent.type)
				) {
					return;
				}
				const prevNode = scopeInfo!.prevNode;
				if (prevNode) {
					pendingPairs.push({ prevNode, nextNode: node });
				}
				scopeInfo!.prevNode = node;
			}

			function verifyPendingPairs(): void {
				for (const { prevNode, nextNode } of pendingPairs) {
					const type = getPaddingType(prevNode, nextNode);
					const paddingLines = getPaddingLineSequences(prevNode, nextNode);
					type.verify(context, prevNode, nextNode, paddingLines);
				}
			}

			function verifyThenEnterScope(node: ASTNode): void {
				verify(node);
				enterScope();
			}

			const selectorMatchListeners = Object.fromEntries(
				Array.from(selectorMatchedNodes.keys(), (selector) => [
					selector,
					(node: ASTNode): void => {
						selectorMatchedNodes.get(selector)?.add(node);
					},
				]),
			);

			return {
				Program: enterScope,
				"Program:exit": () => {
					verifyPendingPairs();
					exitScope();
				},
				BlockStatement: enterScope,
				"BlockStatement:exit": exitScope,
				SwitchStatement: enterScope,
				"SwitchStatement:exit": exitScope,
				SwitchCase: verifyThenEnterScope,
				"SwitchCase:exit": exitScope,
				StaticBlock: enterScope,
				"StaticBlock:exit": exitScope,
				TSInterfaceBody: enterScope,
				"TSInterfaceBody:exit": exitScope,
				TSModuleBlock: enterScope,
				"TSModuleBlock:exit": exitScope,
				TSTypeLiteral: enterScope,
				"TSTypeLiteral:exit": exitScope,
				TSDeclareFunction: verifyThenEnterScope,
				"TSDeclareFunction:exit": exitScope,
				TSMethodSignature: verifyThenEnterScope,
				"TSMethodSignature:exit": exitScope,
				":statement": verify,
				...selectorMatchListeners,
			};
		},
	};
}
