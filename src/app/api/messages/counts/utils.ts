/**
 * The pure counting helpers live in `src/lib/messages/counts-buckets.ts`, so the stored-counter
 * recount and this endpoint share one definition of a folder and an unread message. Re-exported here
 * for the endpoint's existing imports.
 */
export {
	buildCountsFromCounters,
	buildMessageCounts,
	createEmptyFolderCounts,
	getFolderLabelCount,
	getMessageFolder,
} from "@/lib/messages/counts-buckets";
