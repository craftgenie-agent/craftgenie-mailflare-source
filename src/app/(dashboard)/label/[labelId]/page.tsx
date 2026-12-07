"use client";

import { useParams } from "next/navigation";
import { useLabelViewConfig } from "@/components/labels/use-label-view-config";
import { MessageFolderPage } from "@/components/messages/message-folder-page";

export default function LabelPage() {
	const params = useParams<{ labelId: string }>();
	const config = useLabelViewConfig(params.labelId);
	return <MessageFolderPage config={config} />;
}
