import { runScheduledDatabaseBackup } from "@/lib/backups/runner";
import { runAgentMaintenance } from "@/lib/agent/maintenance";
import { runTrashRetention } from "@/lib/email/trash-retention";
import { runDriveTrashRetention } from "@/lib/drive/retention";
import { runAccountRetention } from "@/lib/accounts/deletion";
import { runJmapChangeRetention } from "@/lib/jmap/changes";
import { runFollowUpReminders } from "@/lib/follow-ups/service";
import { runCalendarReminders } from "@/lib/calendar/reminders";
import { sweepImportJobs } from "@/lib/import/jobs";
import { sweepOrphanedRawMail } from "@/lib/email/raw-sweeper";
import { runRawSizeBackfill } from "@/lib/quota/backfill";
import { runStorageWarningSweep } from "@/lib/quota/service";
import { runStorageRecount } from "@/lib/quota/recount";
import { runMessageCountsRecount } from "@/lib/messages/counts-recount";
import { runSnoozeWake } from "@/lib/email/snooze-wake";
import { isSchedulerDisabled } from "@/lib/scheduler/guard";

/** Fire the daily 02:00 UTC backup and the recurring maintenance jobs, matching the cron triggers in wrangler.jsonc. */
export function startScheduler(env: CloudflareEnv) {
	// CraftGenie fork (P1 item 6): a scratch or restore instance keeps its data still.
	if (isSchedulerDisabled()) return () => {};
	let lastRunDay = "";
	// The sweep is safe to overlap, but on a large installation one run can outlast the interval.
	let sweeping = false;
	const timer = setInterval(() => {
		runAgentMaintenance(env).catch((error) => console.error("Agent maintenance failed", error));
		runTrashRetention(env).catch((error) => console.error("Trash retention failed", error));
		// The folder counters treat a set snooze as snoozed, so expire them on every interval.
		runSnoozeWake(env).catch((error) => console.error("Snooze wake failed", error));
		sweepImportJobs(env).catch((error) => console.error("Import job sweep failed", error));
		runRawSizeBackfill(env).catch((error) => console.error("Raw size backfill failed", error));
		if (!sweeping) {
			sweeping = true;
			runStorageWarningSweep(env).catch((error) => console.error("Storage warning sweep failed", error)).finally(() => { sweeping = false; });
		}
		const now = new Date();
		runFollowUpReminders(env, now).catch((error) => console.error("Follow-up reminders failed", error));
		runCalendarReminders(env, now).catch((error) => console.error("Calendar reminders failed", error));
		const day = now.toISOString().slice(0, 10);
		if (now.getUTCHours() !== 2 || lastRunDay === day) return;
		lastRunDay = day;
		runScheduledDatabaseBackup(env, now).catch((error) => console.error("Scheduled backup failed", error));
		runDriveTrashRetention(env, now).catch((error) => console.error("Drive trash retention failed", error));
		runAccountRetention(env, now).catch((error) => console.error("Account retention failed", error));
		runJmapChangeRetention(env, now).catch((error) => console.error("JMAP change retention failed", error));
		sweepOrphanedRawMail(env, now).catch((error) => console.error("Raw mail sweep failed", error));
		runStorageRecount(env).catch((error) => console.error("Storage recount failed", error));
		runMessageCountsRecount(env).catch((error) => console.error("Message counts recount failed", error));
	}, 60_000);
	return () => clearInterval(timer);
}
