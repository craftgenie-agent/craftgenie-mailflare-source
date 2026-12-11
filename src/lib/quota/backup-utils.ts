/**
 * A backup written before the storage quota has app_settings rows with the Drive-only
 * drive_storage_limit_bytes and no storage_quota_bytes key. Restore would leave the new column null
 * (unlimited), and the migration that copied the Drive limit into it does not run again, so do that
 * copy here. A row that has the key (even null, meaning unlimited) is left alone.
 */
export function carryLegacyStorageLimit(tables: Record<string, Array<Record<string, unknown>> | undefined>): void {
	for (const row of tables.app_settings ?? []) {
		if ("storage_quota_bytes" in row) continue;
		const limit = Number(row.drive_storage_limit_bytes);
		row.storage_quota_bytes = Number.isFinite(limit) && limit > 0 ? limit : null;
	}
}
