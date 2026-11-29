import { NextResponse, type NextRequest } from "next/server";
import { brandIconPath } from "@/lib/branding/craftgenie";

/**
 * CraftGenie fork (FORK.md, "Our changes"): with CG_BRANDING=craftgenie, serve the
 * CraftGenie icons from public/craftgenie/ at upstream's icon URLs. Those URLs are
 * hard-coded in the manifest, the layout, the splash, the service worker and push
 * payloads; rewriting them here keeps every one of those files upstream's. Only the
 * Node runtime runs this before public/; on Workers, static assets are served first.
 */
export function proxy(request: NextRequest) {
	const path = brandIconPath(request.nextUrl.pathname);
	if (path === request.nextUrl.pathname) return NextResponse.next();
	const url = request.nextUrl.clone();
	url.pathname = path;
	return NextResponse.rewrite(url);
}

// Matchers must be literals (statically analysed at build time); keep them equal to BRAND_ICON_PATHS.
export const config = {
	matcher: ["/favicon.ico", "/icon-48.png", "/icon-96.png", "/icon-192.png", "/icon-512.png"],
};
