/**
 * Pure helpers for labels (CraftGenie fork, #6): name and colour validation, and the
 * JMAP keyword form of a label name.
 */

export const LABEL_NAME_MAX_LENGTH = 64;
export const DEFAULT_LABEL_COLOR = "#64748b";
export const LABEL_KEYWORD_PREFIX = "$label:";

/** Trims and collapses whitespace; null when nothing usable is left or it is too long. */
export function normalizeLabelName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	// Control characters would end up in headers of JMAP clients and in the UI.
	// eslint-disable-next-line no-control-regex
	const name = value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
	if (!name || name.length > LABEL_NAME_MAX_LENGTH) return null;
	return name;
}

/** Colours are stored as `#rrggbb` and used in inline styles, so nothing else is accepted. */
export function isLabelColor(value: unknown): value is string {
	return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

/** Case-insensitive comparison key for label names: names are unique per owner whatever their case. */
export function labelNameKey(name: string): string {
	return name.toLocaleLowerCase("en-US");
}

/**
 * IMAP/JMAP keyword characters (RFC 8621 §4.1.1, RFC 3501 atom): printable ASCII except
 * `( ) { ] % * " \`. `~` is kept free as this encoding's escape character.
 */
function isKeywordChar(code: number): boolean {
	return code >= 0x21 && code <= 0x7e && !'(){]%*"\\~'.includes(String.fromCharCode(code));
}

/**
 * The JMAP keyword for a label: `$label:` plus the lowercased name, with every byte that may
 * not appear in a keyword written as `~xx` (UTF-8, hex). Reversible with labelNameFromKeyword.
 */
export function labelKeyword(name: string): string {
	let out = LABEL_KEYWORD_PREFIX;
	for (const byte of new TextEncoder().encode(labelNameKey(name))) {
		out += isKeywordChar(byte) ? String.fromCharCode(byte) : `~${byte.toString(16).padStart(2, "0")}`;
	}
	return out;
}

/** The lowercased label name a `$label:` keyword stands for, or null for any other keyword. */
export function labelNameFromKeyword(keyword: string): string | null {
	if (typeof keyword !== "string" || !keyword.toLowerCase().startsWith(LABEL_KEYWORD_PREFIX)) return null;
	const encoded = keyword.slice(LABEL_KEYWORD_PREFIX.length);
	const bytes: number[] = [];
	for (let index = 0; index < encoded.length; index += 1) {
		const char = encoded[index];
		if (char === "~") {
			const hex = encoded.slice(index + 1, index + 3);
			if (!/^[0-9a-f]{2}$/i.test(hex)) return null;
			bytes.push(parseInt(hex, 16));
			index += 2;
		} else {
			bytes.push(char.charCodeAt(0));
		}
	}
	if (bytes.length === 0) return null;
	try {
		return labelNameKey(new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes)));
	} catch {
		return null;
	}
}
