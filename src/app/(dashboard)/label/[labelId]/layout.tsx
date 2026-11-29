"use client";

import { useParams } from "next/navigation";
import { useLabelViewConfig } from "@/components/labels/use-label-view-config";
import { MessageSplitLayout } from "@/components/messages/message-split-layout";

export default function LabelLayout({ children }: { children: React.ReactNode }) {
	const params = useParams<{ labelId: string }>();
	const config = useLabelViewConfig(params.labelId);
	return <MessageSplitLayout config={config}>{children}</MessageSplitLayout>;
}
