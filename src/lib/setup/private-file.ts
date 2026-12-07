import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Writes a secret or a single-use link to the instance state directory. Only the host's
 * user may read it: the file is 0600 and its directory 0700, and an existing file with
 * looser permissions is corrected. Never logged by callers.
 */
export function writePrivateFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, content, { mode: 0o600 });
	chmodSync(path, 0o600);
}
