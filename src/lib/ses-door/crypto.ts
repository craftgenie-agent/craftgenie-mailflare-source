import { customAlphabet } from "nanoid";
import { sesDoorSettings } from "./settings";

/**
 * SigV4 signs with the secret itself, so the server must be able to read it back: it is stored
 * encrypted, never hashed. AES-256-GCM with a key derived (HKDF-SHA256) from `CG_SES_ENCRYPTION_KEY`.
 * There is deliberately no generated fallback: a value created on first use could be lost or raced
 * (two first requests each storing their own), leaving keys sealed with a value nobody has. Without the
 * setting no SES key is issued. The access key id is the additional data, so a ciphertext only opens
 * on its own row.
 */
const INFO = new TextEncoder().encode("craftgenie-ses-door-secret-v1");
const VERSION = "v1";

export class SesEncryptionKeyMissingError extends Error {
	constructor() {
		super("SES keys need CG_SES_ENCRYPTION_KEY on the server. Ask the administrator to set it.");
	}
}

/** Shaped like an AWS access key id (20 characters, upper case) so clients that check the format accept it. */
export const generateAccessKeyId = (() => {
	const tail = customAlphabet("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16);
	return () => `CGSK${tail()}`;
})();

/** 40 characters, like an AWS secret access key; letters and digits only, so it survives copy and paste. */
export const generateSecretAccessKey = customAlphabet("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", 40);

async function aesKey(): Promise<CryptoKey> {
	const material = sesDoorSettings().encryptionKey;
	if (!material) throw new SesEncryptionKeyMissingError();
	const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(material), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: INFO }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export async function encryptSecret(accessKeyId: string, secret: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(accessKeyId) }, await aesKey(), new TextEncoder().encode(secret));
	return `${VERSION}:${toBase64(iv)}:${toBase64(new Uint8Array(sealed))}`;
}

/** Null when the value cannot be opened: no or another encryption key, a row it was not made for, or damage. */
export async function decryptSecret(accessKeyId: string, ciphertext: string): Promise<string | null> {
	const [version, iv, sealed] = ciphertext.split(":");
	if (version !== VERSION || !iv || !sealed) return null;
	if (!sesDoorSettings().encryptionKey) return null;
	try {
		const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv), additionalData: new TextEncoder().encode(accessKeyId) }, await aesKey(), fromBase64(sealed));
		return new TextDecoder().decode(opened);
	} catch {
		return null;
	}
}
