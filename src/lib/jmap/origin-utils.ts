/**
 * The public origin for the JMAP Session's absolute URLs and the discovery
 * redirect.
 *
 * Behind a reverse proxy the Node server sees the proxy's own address
 * (http://0.0.0.0:3000), which is useless to a mail app. APP_URL is the
 * configured truth. Only when it is unset and the deployment opted into
 * TRUST_PROXY do we read X-Forwarded-Proto / X-Forwarded-Host, because without
 * that opt-in any client can spoof those headers.
 */

const TRUSTED_VALUES = new Set(["1", "true", "yes"]);

export type ForwardedOriginHeaders = {
	proto?: string | null;
	host?: string | null;
};

/** The forwarding headers a request carries, for `resolvePublicOrigin`. */
export function forwardedOriginHeaders(request: Request): ForwardedOriginHeaders {
	return { proto: request.headers.get("x-forwarded-proto"), host: request.headers.get("x-forwarded-host") };
}

/** The existing deployment switch that says a reverse proxy is in front. */
export function trustProxyEnabled(value: string | null | undefined): boolean {
	return TRUSTED_VALUES.has((value ?? "").trim().toLowerCase());
}

function normalizeHttpOrigin(value: string | null | undefined): string | null {
	const candidate = value?.trim();
	if (!candidate) return null;
	try {
		const url = new URL(candidate);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		return url.origin;
	} catch {
		return null;
	}
}

/** First hop of a comma-separated forwarding header. */
function firstHeaderValue(value: string | null | undefined): string | null {
	return value?.split(",")[0]?.trim() || null;
}

function forwardedOrigin(headers: ForwardedOriginHeaders): string | null {
	const proto = firstHeaderValue(headers.proto)?.toLowerCase();
	const host = firstHeaderValue(headers.host);
	if (!host || (proto !== "http" && proto !== "https")) return null;
	try {
		const url = new URL(`${proto}://${host}`);
		// The value must be a bare host: refuse userinfo, a path, a query or a fragment.
		if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
		return url.origin;
	} catch {
		return null;
	}
}

/**
 * APP_URL first, then the forwarded headers when TRUST_PROXY allows them, then
 * the request's own origin (today's behaviour for a direct deployment).
 */
export function resolvePublicOrigin(requestUrl: URL, env: Pick<CloudflareEnv, "APP_URL" | "TRUST_PROXY">, forwarded: ForwardedOriginHeaders = {}): string {
	const configured = normalizeHttpOrigin(env.APP_URL);
	if (configured) return configured;
	if (trustProxyEnabled(env.TRUST_PROXY)) {
		const trusted = forwardedOrigin(forwarded);
		if (trusted) return trusted;
	}
	return requestUrl.origin;
}

/** RFC 8620 §2.2 autodiscovery: the endpoint redirects to the Session resource. */
export function discoveryRedirectUrl(requestUrl: URL, env: Pick<CloudflareEnv, "APP_URL" | "TRUST_PROXY">, forwarded: ForwardedOriginHeaders = {}): string {
	return `${resolvePublicOrigin(requestUrl, env, forwarded)}/jmap/session`;
}
