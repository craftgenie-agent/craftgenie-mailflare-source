"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { useLanguage } from "@/components/language-provider";

/**
 * CraftGenie fork: the notice every page shows while `CG_SUSPENDED=on`. The layout is a
 * server component and passes the flag from the environment, so no request is needed.
 *
 * The banner sits in the page flow (sticky, so it stays visible when a page scrolls) and
 * publishes its measured height as `--suspension-banner-height`. The full-height layouts
 * subtract that variable, so the banner never covers the app's navigation, and it may wrap
 * freely on a phone.
 */
export function SuspensionBanner({ suspended }: { suspended: boolean }) {
	const { t } = useLanguage();
	const ref = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const element = ref.current;
		if (!suspended || !element) return;
		const root = document.documentElement;
		const update = () => root.style.setProperty("--suspension-banner-height", `${element.offsetHeight}px`);
		update();
		const observer = new ResizeObserver(update);
		observer.observe(element);
		return () => {
			observer.disconnect();
			root.style.removeProperty("--suspension-banner-height");
		};
	}, [suspended]);

	if (!suspended) return null;
	return (
		<div ref={ref} role="alert" className="sticky top-0 z-[200] border-b border-amber-300 bg-amber-100 px-4 py-2 text-center text-sm text-amber-900">
			<span>{t("suspension.notice")}</span>{" "}
			<Link href="/billing" className="font-medium underline underline-offset-2">
				{t("suspension.billingDetails")}
			</Link>
		</div>
	);
}
