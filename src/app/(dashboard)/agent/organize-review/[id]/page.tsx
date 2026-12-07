"use client";

import { useParams } from "next/navigation";
import { OrganizeReview } from "@/components/agent/organize-review";

export default function OrganizeReviewPage() {
	const { id } = useParams<{ id: string }>();
	return <OrganizeReview requestId={id} />;
}
