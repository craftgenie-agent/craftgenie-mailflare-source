/**
 * CraftGenie fork (P1 item 6): `CG_DISABLE_SCHEDULER=on` stops the periodic jobs on an
 * instance that is a scratch copy or a restore being checked. Those instances must not
 * fire reminders, run retention, take a backup, recount counters or prune anything while
 * a person looks at them, and two schedulers must never work on one database.
 *
 * Read from process.env, which both runtimes populate (Workers vars are on process.env).
 * Off, unset or any other value keeps the scheduler as it was.
 */
export function isSchedulerDisabled(value: string | undefined = process.env.CG_DISABLE_SCHEDULER): boolean {
	return value?.trim().toLowerCase() === "on";
}
