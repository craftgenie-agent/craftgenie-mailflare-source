# Email assistant and MCP

Configure the AI provider in **Admin → Agent**. Mailflare supports Cloudflare Workers AI and OpenAI-compatible providers. You can configure multiple models, then choose a model for each mailbox in the assistant's **Settings** view. Assistant chat is available by default once a provider is configured; an admin can turn it off in **Admin → Agent**. The assistant works within the selected mailbox. Mailbox managers can set writing instructions, a draft reviewer, and a daily auto-draft limit. Automatic reply drafts are off until enabled for that mailbox, and a person must review a draft before sending it. **Admin → Agent → View Usage** shows AI request totals, estimated spend, daily usage, and a paginated activity log.

The `list_emails` tool uses cursor pagination: omit `cursor` or set it to `null` for the first page, then pass the exact `nextCursor` returned by the previous page for the same mailbox and folder. A `null` `nextCursor` means there are no more pages. Cursors are message IDs, not page numbers or offsets; an invalid or inaccessible cursor returns retry guidance rather than restarting pagination silently.

You can follow up on an assistant draft in chat. The assistant can revise its body, subject, sender, recipients, and send time, copy an attachment from an email in the selected mailbox, or remove a draft attachment. It reads the latest draft revision before editing. A requested send time does not queue delivery on its own: the assistant creates a review link, and the user confirms the exact draft and time in Mailflare. The composer can also edit an assistant draft, add local files, and request the same review. Apply the latest database migration before using scheduled assistant drafts.

While the assistant is responding, you can enter more messages. They appear in a queue above the prompt and run in order after the current response. You can edit or remove a queued message, or choose **Steer** to stop the current response and send that queued message next. Switching chats or closing the assistant clears the local queue.

To connect an external AI client, create a key in **Settings → API keys** and enable **Allow MCP access**. Choose the permitted mailboxes and mail tools. After creation, copy the key or the ready-made AI agent instructions; the key is shown only once. Connect the client to `https://<your-mailflare-origin>/mcp` using Streamable HTTP and `Authorization: Bearer <key>`. Mail MCP access is limited to the selected mailboxes and the key owner's current permissions. An alias shares its parent mailbox, so selecting that mailbox also includes mail delivered to its aliases. The MCP `request_send` tool creates a review request; sending still requires confirmation in Mailflare. MCP mail tools do not require an AI provider.

MCP clients can use `update_draft` for the same draft fields and attachments, then `request_send` to create a human review for immediate or scheduled delivery. Attachment additions copy an existing file from an email in the key's permitted mailbox; local files are added through the composer.

Calendar access uses separate **Read calendar** and **Manage calendar** MCP permissions. The personal calendar exposes `get_calendars`, `get_schedule`, `search_events`, `get_event`, `find_free_time`, `create_event`, `update_events`, and `delete_events`. Calendar-only keys need no mailbox selection. Calendar writes save immediately. Event updates and deletes use series IDs and affect the entire recurring series; these tools record attendees, and send invitations only as described under "Calendar invitations" below. Deletes never send cancellations. Supply absolute ISO 8601 times with offsets. Schedule and availability ranges are limited to 90 days.

## Labels, folders and rules from instructions

The assistant and MCP keys can organise a mailbox from instructions such as "label mail from my accountant as Taxes and archive it". The same tools serve both:

- `manage_labels` and `manage_folders`: list, create, rename and delete.
- `manage_rules`: list, create, update, enable, disable and delete the mailbox's rules. A rule matches the sender or recipient address, the subject or the message text, and then labels, stars, marks read, and archives, files in a folder, or moves to spam or trash. A label or folder named in a rule that does not exist yet is created when the rule is approved.
- `label_emails` and `move_emails_to_folder`: label or file up to 20 emails the user named.
- `preview_rule`: how many existing emails a rule (saved or not) matches, with the newest 10.
- `apply_rule_to_existing`: run a rule once over the existing mail in the inbox and archive.
- `get_organize_request`: whether a proposed change is still pending.

Creating, changing, enabling, disabling or deleting a rule, applying a rule to existing mail, and deleting a label or folder that holds mail or is used by a rule only **propose** the change. The tool returns `pending_approval` and a `reviewUrl`; the signed-in user opens it in Mailflare, sees the change in plain language with the number of existing emails it matches and a sample, and approves or rejects it. Nothing changes before that, and an API key cannot approve. A proposal expires after 24 hours, and approval is refused if the rule was changed in the meantime, or, for a change that also applies the rule to existing mail, while that rule is still being applied. If the rule is saved but its run over existing mail cannot start, the approval says so; run `apply_rule_to_existing` again later. Creating and renaming labels and folders, and labelling or filing emails the user named, happen at once. Deleting a folder moves its mail back to the inbox.

The tools never see forwarding rules or domain rules (forwarding or rejecting mail during delivery); those stay with the user and the administrator. Every change is written to the audit log with who made it: `assistant` or `MCP key <name>`, and for approved changes the user who approved them.

Over MCP these tools need the **Manage labels, folders and rules** permission (`mcp:organize-settings`), which is off unless ticked when the key is created. The older **Organize mail** permission (mark read, move to inbox, archive, spam or trash, notes) does not include it.

For management tools, create a separate MCP key in **Admin → API keys**. Its selected domain, account, and mailbox management permissions do not grant access to mail content. This page also provides copyable AI agent instructions after key creation.

## Starting prompts per page

The assistant's empty chat suggests work that fits the page it is open on. On mail pages it keeps the mailbox set (summarize recent mail, suggest a reply, find action items) or, with an email open, the set for that email. On **Calendar** it suggests "What's on my schedule this week", "Find a free slot for a meeting" and "Schedule a meeting with…". On **Booking**: "Show my booking pages", "Upcoming bookings" and "Change my availability…". On **Contacts**: "Find a contact…", "Add a contact…" and "Save contacts from my latest email". On **Drive** (which now has the assistant panel too): "Find a file…", "Recent files" and "Save attachments to Drive". A prompt ending in "…" goes into the input so you can finish it; the others are sent at once.

## Calendar invitations

`create_event` with `sendInvitations: true` and attendees, and `update_events` with `sendUpdates: true`, email the attendees a calendar invitation (or the updated invitation), from a mailbox the user can send from, with the same sender the Calendar uses. They only **propose** it: the tool returns `pending_approval` and a `reviewUrl`, the signed-in user sees the event, its time in its time zone, the sender, every recipient and the exact text of the email (the event's description), and approves or rejects it. On approval the event is saved (or changed) and only then are the invitations sent; each appears in Sent like other mail. Nothing is saved or sent before that, and an API key cannot approve.

- The assistant sends from the mailbox it is open on. An MCP key sends from one of its mailboxes (`mailboxId` is needed when it has several) and needs **Request send** (`mcp:request-send`) besides **Manage calendar**, as a REST key needs `send`. `from` picks another address of that mailbox; the default is its own address.
- Approval re-checks that the user may still send from that mailbox and, for an update, refuses when anything in an event (its text, time, attendees or sender) changed since it was proposed. A proposal expires after 24 hours and can be approved once.
- Updates can only be sent for events the user organises, not for events that came from someone else's invitation. An update goes out from the mailbox the event's invitations came from (guests' calendars accept updates only from their organizer); proposing it from another mailbox is refused. Pass `from` when the original invitation used another address of that mailbox.
- Repeating events cannot be invited yet: the invitation file has no repeat rule, so a guest would get only the first meeting. The tool refuses rather than send that.
- If an invitation cannot be delivered, the event stays saved, and the approval page and the request's status say which address did not get it.
- The proposal, the saved event and the sent invitations are written to the audit log as `assistant` or `MCP key <name>`, with the user who approved.

Without `sendInvitations` / `sendUpdates` the tools behave as before: `create_event` saves at once and only records attendees, and `update_events` and `delete_events` use their own review link and send nothing.

## Booking pages

- `list_booking_events`: the user's booking pages with their duration, bookable weekdays and hours (with time zone), on/off state and public link.
- `get_booking_slots`: the times a guest could book on one page now, up to 60 days ahead.
- `list_bookings`: upcoming bookings made through the pages, with the guest's name, email, extra guests and notes. Guests write those, so they are marked as untrusted content.
- `update_booking_event`: change a page's weekdays, hours, time zone, duration, on/off state, name, description or location. This only **proposes** the change, like the rule changes above. The approval page shows each field before and after, and approval is refused if anything on the page was edited in the meantime.

Over MCP these need **Read booking pages** (`mcp:booking-read`) or **Change booking pages** (`mcp:booking-write`), and no mailbox. The assistant and MCP have them only while the user's Calendar is on.

## Contacts

Contacts belong to a mailbox's owner, so these tools work in one mailbox: the assistant's, or one the MCP key was given.

- `search_contacts` and `get_contact`: find contacts by name or address, and read one (name, where it came from, blocked, last seen). They need read access to the mailbox.
- `save_contact`: add one contact the user named, or change its name. This happens at once and needs full access to the mailbox. Without a name, an existing contact keeps its name. The name of another user's account cannot be changed.
- `save_contacts`: add or update 2 to 50 contacts at once, for example the people in a thread. This only proposes the change, for the user to approve; each saved contact is audited. A contact that cannot be saved (such as another user's own address) is skipped, and the approval page says which.

Over MCP these need **Read contacts** (`mcp:contacts-read`) or **Manage contacts** (`mcp:contacts-write`). Contact names learned from mail were chosen by the senders and are marked as untrusted content.

## Drive

- `search_drive`: find files and folders by name across the user's own Drive, list a folder's contents, list what others shared with the user, or the newest files. Items under a trashed folder are not found.
- `get_drive_item`: one file or folder, with its size, type, owner, the user's role, its folder path, and (for the owner) how many people it is shared with and whether it has a public link.
- `save_attachments_to_drive`: save the attachments of one email in the mailbox (all, or the ones named) to the top of My Drive or one of the user's own folders. This happens at once. Each file counts towards the user's storage quota, and is checked against it one at a time: a file that does not fit is listed under `failed` and not saved. A file saved before is returned as `alreadySaved`. Inline images are not attachments.

Links are in-app (`/drive?folder=…`, and `/api/drive/items/<id>/content` for a file): they open only for a signed-in user who can see the item, so they are safe to pass on. A public sharing link is never returned. Deleting, moving and sharing are left to the user in Drive.

Over MCP, **Read Drive** (`mcp:drive-read`) needs no mailbox; **Save to Drive** (`mcp:drive-write`) needs one, since the attachments come from its mail. File names can come from other people and are marked as untrusted content. The assistant and MCP have these tools only while the user's Drive is on.

Every new scope is off unless ticked when the key is created, and read and write are separate. Every change is written to the audit log (`booking.event.update`, `contacts.save`, `drive.attachments.save`) as `assistant` or `MCP key <name>`, with the approving user for approved changes.
