# Privacy boundary

The public domi plugin contains workflow logic, neutral taxonomy rules, writing guidance, tests, and public assets only.

It must not contain:

- personal names, emails, account identifiers, local usernames, or absolute home paths;
- Feishu tenant domains, user IDs, Base/Table/Field IDs, Wiki IDs, or access tokens;
- PLAUD cookies, browser profiles, recordings, transcripts, or workflow state;
- user-managed news/RSS/official-account/podcast source lists, watch keywords, podcast download queues, temporary audio, or source watermarks;
- SQLite databases, user Markdown documents, attachments, logs, or diagnostics;
- API keys, signing material, GitHub tokens, Apple credentials, or private repository credentials.

This includes the configured `1.待办事项` document locator, Outlook email/account hint, common calendar attendees, Base and table identifiers, Wiki mappings, and local filesystem paths.

The plugin and Mac app share the local configuration. Standalone setup creates a workspace under Documents or a folder selected by the user. The configuration and SQLite file live in the user's Application Support directory. Existing settings, including `DOMI_CONFIG_PATH` overrides, are reused. Setup does not enable optional connections or scheduled tasks. Outlook OAuth is owned by the Outlook Calendar connector and is never stored by this plugin. Feishu mode never silently falls back to local storage after an authorization failure.

Podcast ingestion only reads public, free episode pages or RSS enclosures. The plugin does not ship or collect private platform API endpoints, browser cookies, paid/private audio, DRM bypasses, downloaded audio, or PLAUD transcripts. Authorized podcast audio is uploaded only to the user’s own PLAUD account; complete audio and transcripts remain in the user’s private runtime data and library.

Every public root commit and release candidate must pass both the current-tree and full-history checks in `scripts/public-release-check.cjs`.

## Optional WeChat bridge

Installing the plugin does not sign in to WeChat or start a background process. The optional user launch agent accesses the paired owner's messages and attachments through iLink. Task inputs go to the configured Codex runtime and its enabled tools. The local queue shares task titles, status and results with the same OS account. The owner can request results from WeChat. Local submissions do not automatically push results. Keep credentials, task snapshots, attachments and logs private. Local state and runtime dependencies are excluded from the public release.

When the owner enables proactive alerts, the private local outbox retains pending or unconfirmed text for recovery. The bridge clears the payload on acceptance, final rejection or expiry (at most 12 hours, cleaned on the next bridge check), and discards queued text after authorization changes. Delivery records retain status and sanitized reason codes for up to 31 days. An ambiguous request is never retried without an explicit owner command.
