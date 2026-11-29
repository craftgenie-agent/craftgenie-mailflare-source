export type ParsedSearchQuery = {
	/** Free text after operators are removed; matched against every indexed column. */
	text: string;
	from?: string;
	to?: string;
	subject?: string;
	hasAttachment?: boolean;
	/** Label names from `label:`; a message must carry each of them (case-insensitive). */
	labels?: string[];
	read?: "read" | "unread";
	starred?: boolean;
	/** Inclusive lower bound on the message date, from `after:YYYY-MM-DD`. */
	after?: Date;
	/** Exclusive upper bound on the message date, from `before:YYYY-MM-DD`. */
	before?: Date;
	/** True when anything in the query needs the full-text index. */
	needsFullText: boolean;
};

export type SearchToken = { term: string; negate: boolean; phrase: boolean };
