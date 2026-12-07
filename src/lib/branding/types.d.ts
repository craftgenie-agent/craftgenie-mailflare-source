export type Branding = {
	appName: string;
	hasCustomIcon: boolean;
	canCustomizeBranding: boolean;
	/** CraftGenie fork (#17): present only under CG_BRANDING=craftgenie. */
	craftgenie?: { sourceUrl: string | null };
};
