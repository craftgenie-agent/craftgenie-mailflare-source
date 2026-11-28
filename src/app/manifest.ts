import type { MetadataRoute } from "next";
import { defaultAppNames } from "@/lib/branding/craftgenie";

// CG_BRANDING is read at request time; a prerendered manifest would keep the build's name.
export const dynamic = "force-dynamic";

export default function manifest(): MetadataRoute.Manifest {
	const { appName, shortName } = defaultAppNames();
	return {
		name: appName,
		short_name: shortName,
		description: "Email, anywhere.",
		id: "/",
		scope: "/",
		start_url: "/inbox",
		display: "standalone",
		background_color: "#ffffff",
		theme_color: "#ffffff",
		icons: [
			{ src: "/icon-192.png", sizes: "192x192", type: "image/png" },
			{ src: "/icon-512.png", sizes: "512x512", type: "image/png" },
		],
	};
}
