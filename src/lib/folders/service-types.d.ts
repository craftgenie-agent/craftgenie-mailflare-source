import type { folders } from "@/db/schema";

export type FolderRow = typeof folders.$inferSelect;

export type FolderResult = { ok: true; folder: FolderRow } | { ok: false; error: string; status: number };
