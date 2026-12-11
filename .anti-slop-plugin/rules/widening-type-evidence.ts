import type { ESTree } from "@oxlint/plugins";

export type BroadTypeKind = "top" | "object" | "record";

function unwrapTypeParentheses(type: ESTree.TSType): ESTree.TSType {
	let current = type;
	while (current.type === "TSParenthesizedType") {
		current = current.typeAnnotation;
	}
	return current;
}

function typeReferenceName(type: ESTree.TSTypeReference): string | null {
	return type.typeName.type === "Identifier" ? type.typeName.name : null;
}

function isUnknownOrAnyType(type: ESTree.TSType): boolean {
	const unwrapped = unwrapTypeParentheses(type);
	return unwrapped.type === "TSUnknownKeyword" || unwrapped.type === "TSAnyKeyword";
}

function isBroadRecordKeyType(type: ESTree.TSType): boolean {
	const unwrapped = unwrapTypeParentheses(type);
	if (
		unwrapped.type === "TSStringKeyword" ||
		unwrapped.type === "TSNumberKeyword" ||
		unwrapped.type === "TSSymbolKeyword"
	) {
		return true;
	}
	if (unwrapped.type === "TSUnionType") {
		return unwrapped.types.every(isBroadRecordKeyType);
	}
	return unwrapped.type === "TSTypeReference" && typeReferenceName(unwrapped) === "PropertyKey";
}

function isBroadRecordType(type: ESTree.TSType): boolean {
	const unwrapped = unwrapTypeParentheses(type);

	if (unwrapped.type === "TSTypeReference") {
		if (typeReferenceName(unwrapped) === "Readonly") {
			const [inner] = unwrapped.typeArguments?.params ?? [];
			return inner !== undefined && isBroadRecordType(inner);
		}

		if (typeReferenceName(unwrapped) !== "Record") {
			return false;
		}
		const parameters = unwrapped.typeArguments?.params ?? [];
		return (
			parameters.length === 2 &&
			parameters[0] !== undefined &&
			parameters[1] !== undefined &&
			isBroadRecordKeyType(parameters[0]) &&
			isUnknownOrAnyType(parameters[1])
		);
	}

	if (unwrapped.type !== "TSTypeLiteral" || unwrapped.members.length !== 1) {
		return false;
	}
	const [member] = unwrapped.members;
	const [parameter] = member?.type === "TSIndexSignature" ? member.parameters : [];
	return (
		member?.type === "TSIndexSignature" &&
		member.parameters.length === 1 &&
		parameter !== undefined &&
		isBroadRecordKeyType(parameter.typeAnnotation.typeAnnotation) &&
		isUnknownOrAnyType(member.typeAnnotation.typeAnnotation)
	);
}

export function broadTypeKind(type: ESTree.TSType): BroadTypeKind | null {
	const unwrapped = unwrapTypeParentheses(type);
	if (unwrapped.type === "TSUnknownKeyword" || unwrapped.type === "TSAnyKeyword") {
		return "top";
	}
	if (unwrapped.type === "TSObjectKeyword") {
		return "object";
	}
	return isBroadRecordType(unwrapped) ? "record" : null;
}

function normalizedTypeText(sourceText: string, type: ESTree.TSType): string {
	return sourceText.slice(type.start, type.end).replaceAll(/\s+/gu, "");
}

function typesHaveSameSyntax(
	sourceText: string,
	left: ESTree.TSType | null,
	right: ESTree.TSType,
): boolean {
	return (
		left !== null &&
		normalizedTypeText(sourceText, unwrapTypeParentheses(left)) ===
			normalizedTypeText(sourceText, unwrapTypeParentheses(right))
	);
}

function isDefinitelyObjectType(type: ESTree.TSType): boolean {
	const unwrapped = unwrapTypeParentheses(type);
	if (
		unwrapped.type === "TSArrayType" ||
		unwrapped.type === "TSConstructorType" ||
		unwrapped.type === "TSFunctionType" ||
		unwrapped.type === "TSMappedType" ||
		unwrapped.type === "TSObjectKeyword" ||
		unwrapped.type === "TSTupleType"
	) {
		return true;
	}

	if (unwrapped.type === "TSTypeLiteral") {
		return unwrapped.members.length > 0;
	}
	if (unwrapped.type === "TSIntersectionType") {
		return unwrapped.types.every(isDefinitelyObjectType);
	}
	if (unwrapped.type === "TSTypeOperator") {
		return unwrapped.operator === "readonly" && isDefinitelyObjectType(unwrapped.typeAnnotation);
	}
	return false;
}

function isDefinitelyNarrowerRecordType(type: ESTree.TSType): boolean {
	const unwrapped = unwrapTypeParentheses(type);
	if (unwrapped.type === "TSTypeLiteral") {
		return unwrapped.members.some((member) => member.type !== "TSIndexSignature");
	}

	if (unwrapped.type !== "TSTypeReference") {
		return false;
	}
	if (typeReferenceName(unwrapped) === "Readonly") {
		const [inner] = unwrapped.typeArguments?.params ?? [];
		return inner !== undefined && isDefinitelyNarrowerRecordType(inner);
	}
	if (typeReferenceName(unwrapped) !== "Record") {
		return false;
	}

	const parameters = unwrapped.typeArguments?.params ?? [];
	return parameters.length === 2 && parameters[1] !== undefined && !isUnknownOrAnyType(parameters[1]);
}

export function assertionIsNarrower(
	sourceText: string,
	broadKind: BroadTypeKind,
	evidenceType: ESTree.TSType | null,
	assertedType: ESTree.TSType,
): boolean {
	if (broadTypeKind(assertedType) !== null) {
		return false;
	}
	if (broadKind === "top") {
		return true;
	}
	if (typesHaveSameSyntax(sourceText, evidenceType, assertedType)) {
		return true;
	}
	if (broadKind === "object") {
		return isDefinitelyObjectType(assertedType);
	}
	return isDefinitelyNarrowerRecordType(assertedType);
}
