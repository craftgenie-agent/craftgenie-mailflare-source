import type { LicenseEntitlements } from "./types";

/**
 * CraftGenie fork (FORK.md, "Our changes"): CG_ALL_FEATURES=true grants every licence
 * entitlement without a licence, so hosted instances can have several accounts, shared
 * mailboxes, forwarding and branding. Unset keeps upstream's behaviour. Read from
 * process.env, which both runtimes populate, so callers without an env (the mailbox
 * access checks) see the same answer.
 */
export function allFeaturesUnlocked(): boolean {
	return process.env.CG_ALL_FEATURES === "true";
}

export const ALL_FEATURES_ENTITLEMENTS: LicenseEntitlements = {
	plan: "team",
	canCustomizeBranding: true,
	canManageAccounts: true,
	canShareMailboxes: true,
	accountSeatLimit: null,
	canForwardEmail: true,
};
