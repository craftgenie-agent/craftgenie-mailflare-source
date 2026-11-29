import { MAX_SES_BODY_BYTES, handleSesRequest, tooLargeResponse } from "./handler";
import type { SesDoorOptions } from "./types";

/** The body, or null as soon as it passes the limit; the stream is cancelled then, not read to the end. */
async function readBounded(request: Request): Promise<Uint8Array | null> {
	if (!request.body) return new Uint8Array(0);
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_SES_BODY_BYTES) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

/** The door for a fetch-style runtime (the Worker): the request as received, before the app sees it. */
export async function handleSesFetch(env: CloudflareEnv, request: Request, basePath: string, options?: SesDoorOptions): Promise<Response> {
	const url = new URL(request.url);
	const headers: Record<string, string> = {};
	request.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
	const path = url.pathname.slice(basePath.length) || "/";
	const tooLarge = () => tooLargeResponse(request.method, path, headers["content-type"] ?? "");
	if (Number(headers["content-length"] ?? 0) > MAX_SES_BODY_BYTES) return tooLarge();
	const body = await readBounded(request);
	if (!body) return tooLarge();
	return handleSesRequest(env, { method: request.method, url, headers, body }, basePath, options);
}
