<p align="center">
  <a href="./README.md">中文</a> · <strong>English</strong>
</p>

<p align="center">
  <img src="assets/domi-icon.png" width="88" alt="domi plugin">
</p>

<h1 align="center">domi plugin</h1>

<p align="center">
  <strong>Research companies, write meeting notes, and track deals in Codex</strong>
</p>

<p align="center">
  New to domi? Start with the Codex plugin. You can do most everyday investment work in chat without installing the Mac app.
</p>

<p align="center">
  <a href="#start-here"><strong>Get started in Codex</strong></a>
  ·
  <a href="#optional-connections">Connect your library and WeChat</a>
  ·
  <a href="https://github.com/1DeepSheep/domi/blob/main/README.en.md">Explore the Mac app</a>
</p>

## Start here

**1. Open Codex and check the plugin.** If you can already chat in [Codex](https://developers.openai.com/codex/) on your computer, send it the message below. If domi is already enabled, skip to step 2.

```text
Check whether the domi plugin is enabled in Codex on this computer. Reuse any existing installation and enable it if needed.
If it is missing, install it using https://github.com/1DeepSheep/domi-plugin/blob/main/README.en.md#manual-installation
Keep my other plugins and settings intact. Reuse my existing library or set up a local one in the default location.
Check that domi is enabled and both projects and contacts open. Tell me where my documents are saved.
```

**2. Start a new Codex chat and try this fictional pitch.** You can use the example as written without uploading private material or connecting a library.

```text
Use domi to review this pitch. What do we know, and what needs verification? Give me two questions for the founder. Don't save this to my library.
Pitch: We have 20 companies in a trial. Three of them have signed paid contracts. We haven't disclosed any cash collections.
```

Look for the distinction between **20 trials, 3 signed contracts, and unknown cash collections**. Then try your own pitch deck or transcript to research a company, draft meeting notes, or list follow-ups.

**3. Open your library.** Try “Use domi to show my projects with separate columns for sector, valuation, investors, and city.” New libraries start empty. See [optional connections](#optional-connections) for PLAUD recordings and WeChat.

The installation steps above include local setup. If you installed directly through the Codex interface, domi handles setup on first library use. The default folder is `Documents/domi工作区`. You can specify another location before setup. Existing connections keep their original paths. If files exist without matching settings, domi asks you to check the original location before proceeding.

## Why domi

domi selects investment tools based on the task you describe in Codex and connects research, analysis, record keeping, and follow-ups.

```text
Recordings / documents / web pages / company leads
                         ↓
Transcribe & structure → research & judge → archive locally → track over time → publish to Feishu / schedule actions
```

### 1. Complete end-to-end work instead of stopping at content generation

- An existing PLAUD project recording can move through transcription, structured notes, key takeaways, an investment review, follow-up actions, and repository archival.
- A company name, URL, pitch deck, screenshot, or project file can move through desk research, fact verification, investment rating, project documentation, and structured records.
- An industry scan can move through multi-source discovery, primary-source verification, entity normalization, event deduplication, importance and confidence scoring, priority-entity matching, and event archival.
- For multistage workflows managed by the Router and backed by stage receipts, domi preserves completed artifacts and state and can resume from a verified safe point, reducing the risk of regenerated content, duplicate records, or repeated external actions.

### 2. Produce investment judgment, not just summaries

domi's workflows are built around investment decisions. They cover concise investment reviews, B/A/S ratings, IC memos, prospectus and financial-statement analysis, datapack and pitch-deck analysis, deal-term review, and investment-banking or consulting-style research reports. Material facts are separated from judgment, and important conclusions require sources, dates, and open questions.

### 3. Turn scattered information into compounding institutional memory

Projects, people, industry events, research documents, meeting notes, and tasks live in one local system of record. Within the user's authorized data, domi can search, deduplicate, and connect prior work so each new analysis starts with accumulated context. It can also derive follow-up actions from priority projects, people, and dates.

### 4. Expand an investor's coverage

domi can map sectors, companies, and potential founders through systematic coverage of project pages, papers, open-source repositories, teams, and relationship paths, helping reduce search blind spots. During each user-initiated industry-radar scan, it can track news, financings, policy, technology, companies, and institutions, prioritizing developments that could change an existing investment view.

## Core capabilities

| Capability | What domi can do |
| --- | --- |
| Library and dashboards | Browse a configured project and people library, sector dashboards, and tasks. Filter records and open details. |
| Recordings and meeting notes | Sync existing PLAUD recordings, transcribe them, refine ASR, structure speakers, and produce complete notes, key conclusions, and follow-up actions |
| Project research and intake | Start with a company name, URL, deck, screenshot, or files; complete desk research, deduplication, rating, project documentation, structured records, and attachment archival |
| Investment judgment | High-density 3–5 point reviews, 1–10 scores, B/A/S ratings, risks, and critical validation questions |
| Deep analysis | Analyze prospectuses, annual and quarterly reports, financial statements, datapacks, pitch decks, business models, operations, and financial quality; produce slides or HTML/PDF research decks |
| IC and deal work | IC decision memos, Term Sheet/SAFE/SPA/SHA review, and deal-negotiation preparation |
| Industry radar | News, RSS, priority official WeChat accounts, and public podcast sources; source verification, event-level deduplication, scoring, priority project/person matching, and event archival |
| Company and people mapping | Sector scans, company profiles, potential-founder discovery, public background verification, relationship paths, and next-action recommendations |
| Investment tasks | Derive milestones, meetings, follow-ups, and stalled items from projects, people, industry events, and critical dates |
| Feishu knowledge extension | On explicit request, search or read Base/Wiki/Docs/Drive, create or edit Feishu documents, and publish through Feishu direct messages |
| Outlook scheduling | Organize the topic, time, location, and attendees, then send invitations through the connected Outlook Calendar |

## Typical prompts

Describe the outcome in Codex. Connect any recording service, external account, or library the task needs first.

```text
Sync an existing PLAUD recording, then turn it into notes, an investment view, and follow-up actions.
Research and archive this company, create the project document, and give it an initial rating.
Turn these founder-meeting notes into a concise investment review.
Analyze the business quality, financial quality, and key risks in this prospectus.
Write an IC memo from the materials for this project.
Scan the past week of important AI-for-Science developments, prioritizing tracked companies and people.
Find potential founders worth meeting in embodied intelligence and explain possible introduction paths.
Sync my tasks and identify the people and projects I should follow up on next.
Search our Feishu knowledge base for relevant material and publish the final version as a Feishu document.
Schedule this meeting in Outlook and invite the attendees I specify.
```

When the user only asks to “look into” something, domi defaults to read-only research. It does not infer permission to archive, publish, or schedule. Those actions can be explicitly requested later in the same task.

## Why the workflows are reliable

domi does not merely place several Skills side by side. Its Router locks the workflow, repository backend, stage artifacts, completion criteria, and recovery point for each task:

- **Backend locking within a task:** work cannot silently switch between local storage and Feishu.
- **Deduplication before writes:** projects, people, and industry events are searched before creation; ambiguous or bulk changes require confirmation.
- **Read-back verification:** critical structured records and remote deliverables are verified after writing.
- **Read/write separation:** a research request does not automatically become an archival, publishing, or scheduling action.
- **Fail closed:** incomplete permissions, targets, or image exports stop at the current stage instead of being reported as success.
- **Recoverable execution:** completed artifacts and stage markers are preserved so a failed workflow does not restart from zero.

## A local system of record, with Feishu as an optional knowledge extension

domi always defaults to a local repository: SQLite stores structured indexes, Markdown stores readable documents, and attachments remain in the user's selected `domi workspace`. First-time initialization creates tasks, industry research, industry events, project, and people areas. Re-initialization does not overwrite user content, and app or plugin upgrades do not clear runtime data.

Feishu is an optional knowledge extension and publishing platform, not a second management backend. Once connected, Base, Wiki, Docs, Drive, IM, and Contact remain available, but domi only searches, reads, creates, edits, or sends when the user explicitly requests it:

- New users do not need to configure Base Tokens, Table IDs, or a fixed Wiki Space ID manually.
- Connecting Feishu does not create management Bases, migrate local data, or replace the local system of record.
- Before publishing local Markdown to Feishu, domi performs a preflight; after publishing, it reads back and verifies headings, lists, tables, code, links, images, and content order. If any image fails, it does not degrade into a partial text-only copy.
- Remote copies do not replace local records, and local edits are not pushed without an explicit instruction.
- Users of the legacy Feishu-primary setup keep using their existing Base/Wiki/local-material chain until import and item-level read-back verification complete. The switch is atomic, and legacy Feishu content is not deleted.

## Privacy and safety boundaries

Runtime configuration and user data live outside this repository:

```text
~/Library/Application Support/domi/
~/Documents/domi工作区/
~/Documents/domi/
~/.domi/
```

- Project files, people data, source lists, recordings, transcripts, databases, Feishu identifiers, and credentials are not committed to Git or included in plugin releases.
- User-managed news, RSS, priority official-account, and podcast lists remain in local Application Support.
- PLAUD is optional. The user signs in through a dedicated domi browser profile; the plugin does not read everyday browser profiles. Podcast ingestion only handles public, free, directly downloadable audio and does not read platform cookies or bypass paywalls, private content, HLS/DASH, or DRM.
- Outlook OAuth is managed by Codex's official connector; the plugin does not store its token.
- Feishu write credentials are not passed to Codex. The local app host performs Markdown publishing only from the user's explicit instruction, while Codex receives a completion receipt.

See [PRIVACY.md](PRIVACY.md) for the full boundary.

## Optional connections

| What you want to do | How to start |
| --- | --- |
| Read a pitch deck, summarize a transcript, or prepare an interview | Attach or paste the material in Codex and describe the result you want. |
| File documents or look up companies and contacts | Ask domi to open your projects and contacts. The plugin handles first-time setup, archiving, and lookups on its own. |
| List recent recordings | Sign in to PLAUD, then ask “Use domi to list recent recordings without generating notes.” |
| Schedule follow-ups or industry updates | Enable [local automations](skills/domi-router/references/standalone.md) separately in Codex. They skip refreshes handled by the desktop app while it is running. |
| Send tasks, check progress, or receive alerts on WeChat | [Set up and pair the WeChat component](scripts/wechat-bridge/README.md) on your Mac. Proactive alerts require separate authorization from the owner. |

Work alerts focus on up to three daily priorities, new leads, and updates with specific next steps. Send `/status` to refresh a rejected session. If delivery is uncertain, check your messages before requesting a resend with `/补发提醒`.

Installing the plugin leaves schedules and WeChat alerts off by default. For WeChat, keep your Mac signed in, online, and awake. The [domi Mac app](https://github.com/1DeepSheep/domi/releases/latest) also offers dedicated controls, document editing, and managed plugin updates.

## Standalone controls

Ask Codex to test local reads and writes, set the industries and public sources you follow, or search indexed Markdown and text with file and line references. A new profile does not start scheduled work or grant access to external accounts. [Standalone commands](skills/domi-router/references/local-tools.md) cover optional recording discovery, reversible removal, moved folders and signed personal plugin updates. Optional daily snapshots cover the database, todo ledger and standalone settings. Keep a separate backup of original files.

## Manual installation

These steps are for Codex or anyone comfortable with a terminal. If domi is already enabled, run `sh scripts/setup-library.sh` from the active plugin root to verify or prepare the library. Check that you are signed in to Codex and that your local version supports plugins. Setup, local dashboards and automations require Node.js 22.15 or later with SQLite. Setup also checks for Codex's bundled Node.js.

These commands require Git and the Codex CLI with plugin support. Clone the plugin into your personal directory. If the destination already exists, check its contents first and preserve existing files.

```bash
git clone https://github.com/1DeepSheep/domi-plugin.git ~/plugins/domi
```

Follow the [Codex plugin guide](https://developers.openai.com/codex/plugins/build/) to configure `~/.agents/plugins/marketplace.json`. If the file is missing, use the example below. For an existing file, add only the missing domi entry to the `plugins` array and preserve the marketplace name and other entries.

```json
{
  "name": "personal",
  "interface": { "displayName": "Personal" },
  "plugins": [
    {
      "name": "domi",
      "source": { "source": "local", "path": "./plugins/domi" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Productivity"
    }
  ]
}
```

Run the following command, replacing `personal` with the top-level `name` in your file if it differs.

```bash
codex plugin add domi@personal && sh "$HOME/plugins/domi/scripts/setup-library.sh"
```

Look for `ok=true` and `configured=true`. Setup creates `domi-repository.sqlite3` in the private settings directory and keeps files in the workspace. For a custom location, append `--parent "/absolute/path/to/existing/folder"` on first setup. Open a new Codex chat and try the [first example](#start-here).

## Development and release checks

```bash
python3 /path/to/plugin-creator/scripts/validate_plugin.py .
node scripts/public-release-check.cjs
node scripts/public-release-check.cjs --history
```

Maintainers can place extra sensitive terms in the ignored `.privacy-terms.local` file or provide them through `DOMI_PRIVATE_IDENTITY_TERMS`. Neither the file nor the variable contents may be committed.

## License

[Apache License 2.0](LICENSE)
