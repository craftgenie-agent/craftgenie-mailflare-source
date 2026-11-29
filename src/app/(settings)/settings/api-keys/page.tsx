import { ApiKeysSettings } from "@/components/settings/api-keys-settings";
import { SesKeysSettings } from "@/components/settings/ses-keys-settings";

export default function ApiKeysSettingsPage() {
	return <div className="space-y-10 py-4"><ApiKeysSettings /><SesKeysSettings /></div>;
}
