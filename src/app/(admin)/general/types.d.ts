export interface GeneralSettings {
	outboundAttachmentMaxMb: number;
	/** Default per-user storage quota (mail and Drive) in GB; null when unlimited. */
	storageQuotaGb: number | null;
}
