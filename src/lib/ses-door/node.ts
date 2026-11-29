import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_SES_BODY_BYTES, handleSesRequest, tooLargeResponse } from "./handler";
import { sesDoorBasePath } from "./settings";
import type { SesDoorOptions } from "./types";

async function writeResponse(response: Response, res: ServerResponse): Promise<void> {
	res.statusCode = response.status;
	response.headers.forEach((value, name) => res.setHeader(name, value));
	res.end(Buffer.from(await response.arrayBuffer()));
}

/**
 * The door for the self-hosted Node server, called before Next: serves the request and returns true when
 * it is an SES request (the `/ses` prefix, or a host in CG_SES_HOSTNAMES), and returns false otherwise.
 * Reading the body here keeps it byte for byte what the client signed.
 */
export async function serveSesDoor(env: CloudflareEnv, req: IncomingMessage, res: ServerResponse, options?: SesDoorOptions & { hostnames?: string[] }): Promise<boolean> {
	const host = req.headers.host ?? "localhost";
	// This runs for every request: a Host or path that makes no URL (`Host: %`) must not throw out of
	// the server's listener. It is not an SES request; the app answers it as before.
	let url: URL;
	try {
		url = new URL(req.url ?? "/", `http://${host}`);
	} catch {
		return false;
	}
	const basePath = sesDoorBasePath(url.pathname, host, options?.hostnames);
	if (basePath === null) return false;
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
	}
	const method = req.method ?? "GET";
	const path = url.pathname.slice(basePath.length) || "/";
	try {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).byteLength;
			if (size > MAX_SES_BODY_BYTES) {
				await writeResponse(tooLargeResponse(method, path, headers["content-type"] ?? ""), res);
				req.destroy();
				return true;
			}
			chunks.push(chunk as Buffer);
		}
		const body = new Uint8Array(Buffer.concat(chunks));
		await writeResponse(await handleSesRequest(env, { method, url, headers, body }, basePath, options), res);
	} catch (error) {
		console.error("SES door failed", error);
		if (!res.headersSent) {
			res.statusCode = 500;
			res.end();
		}
	}
	return true;
}
