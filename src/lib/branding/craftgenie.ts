import brand from "../../../craftgenie/branding/brand.json";

/**
 * CraftGenie fork (FORK.md, "Our changes"): CG_BRANDING=craftgenie makes CraftGenie Mail
 * the default name and icon, from craftgenie/branding/. They are defaults, not locks: a
 * name and icon an admin sets on the Branding page still win. Unset, everything is
 * upstream's. Read from process.env, which both runtimes populate, so code without an
 * env (the manifest, the proxy) sees the same answer.
 */
export function craftgenieBrandingEnabled(): boolean {
	return process.env.CG_BRANDING === "craftgenie";
}

const UPSTREAM_APP_NAME = "Mailflare";

/** The default app and PWA short name: CraftGenie Mail's when branding is on, else upstream's. */
export function defaultAppNames(): { appName: string; shortName: string } {
	if (!craftgenieBrandingEnabled()) return { appName: UPSTREAM_APP_NAME, shortName: UPSTREAM_APP_NAME };
	return { appName: brand.appName, shortName: brand.shortName };
}

/**
 * The installation's name from app_settings, or the default when none is set. Every
 * installation's app_settings row is seeded with "Mailflare", so with branding on that
 * value counts as unset too; with branding off this is upstream's `stored || "Mailflare"`.
 */
export function resolveAppName(stored: string | null | undefined): string {
	const { appName } = defaultAppNames();
	return stored && stored !== UPSTREAM_APP_NAME ? stored : appName;
}

/** Upstream's packaged icons in public/; their CraftGenie twins are in public/craftgenie/. */
export const BRAND_ICON_PATHS = ["/favicon.ico", "/icon-48.png", "/icon-96.png", "/icon-192.png", "/icon-512.png"];

/** Where a packaged icon is served from: public/craftgenie/ when branding is on. */
export function brandIconPath(path: string): string {
	return craftgenieBrandingEnabled() && BRAND_ICON_PATHS.includes(path) ? `/craftgenie${path}` : path;
}

/**
 * Extra branding fields the client needs under CraftGenie branding (#17): the sidebar
 * footer then shows the installation's own name instead of upstream's "Powered by
 * Mailflare" credit (which also sent each customer's hostname to mailflare.co), plus
 * CG_SOURCE_URL, the public source of the version we run, as AGPL section 13 requires.
 * Empty when branding is off, so the payload is upstream's.
 */
export function craftgenieBrandingFields(): { craftgenie?: { sourceUrl: string | null } } {
	if (!craftgenieBrandingEnabled()) return {};
	const sourceUrl = process.env.CG_SOURCE_URL?.trim();
	return { craftgenie: { sourceUrl: sourceUrl ? sourceUrl : null } };
}
