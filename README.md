# GhostWork

A Forge app that finds Jira work still owned by people who have
left, and moves it to someone who is still here.

Built for [Codegeist 2026](https://devpost.com/software/ghostwork-v7x69t). [71-second demo video](https://youtu.be/_9kDQ9Sbtik). Judges: use the Forge installation link in the Devpost submission, install on any Jira Cloud site, then Apps → GhostWork → Create demo data.

Deactivating a user in Atlassian admin does not reassign anything.
Their open issues stay assigned to the dead account. Project and
component lead roles stay on them. Saved filters they owned keep
feeding boards nobody else can fix, and their dashboards become
read-only to the team. Atlassian's community write-up counts eight
separate manual steps to offboard one Jira user, and native
automation reaches only two of them because the rest live in the
admin layer. An IDSA survey of 313 IT and security professionals
found only 34% of organisations revoke access on the leaver's last
day, which is how the orphaned work accumulates in the first place.

GhostWork covers every step that has an API, and names the ones
that do not.

## What it does

- **Scan.** `assignee in inactiveUsers() AND statusCategory != Done`,
  plus project/component leads, plus saved filters and dashboards
  with their owners. Grouped per person, with issue keys, projects,
  and named filters and dashboards.
- **Exposure ranking.** Each person gets a 0–100 score from a
  published points table: overdue issues, Highest/High priority,
  work untouched for 90+ days, lead roles, owned filters and
  dashboards. The reasons are printed under every name and exported
  in the CSV, so the score can be audited line by line. It is
  arithmetic, not a model.
- **Project impact.** The same data rolled up by project: orphaned
  issues, ghost leads, and who they belong to, worst project first.
- **Dry-run preview.** Select people, pick one successor, and see
  exactly what would move — counts per person, permission warnings
  for the projects involved, and the eight-step offboarding
  checklist with auto steps counted and manual steps located.
  Nothing moves during preview; counts are re-scanned at preview
  time and again at transfer time.
- **Batch transfer.** Issues reassigned, lead roles updated, filter
  owners changed (`PUT /filter/{id}/owner`), dashboard owners
  changed (`PUT /dashboard/bulk/edit`), eight requests in flight.
  Safe to re-run: anything already moved is absent from the fresh
  scan. Transferring onto another deactivated account is refused.
- **Audit log.** Every person's transfer is one entry: who ran it,
  batch id, what moved, what failed with the API's reason, and how
  many open issues still sit with the leaver afterwards. Partial
  failure is the normal case — the clicker may not administer every
  project — so failures are counted and named, never swallowed.
- **Trend.** Each site scan stores a snapshot (totals + ghost ids,
  last 26 kept). The dashboard shows movement since the previous
  scan and the orphaned-issue history, so drift is visible without
  anyone remembering last week's number. A weekly scheduled scan
  keeps the history alive between visits.
- **CSV report.** One row per person with score, band, counts and
  reasons, ready to paste into the ticket or spreadsheet the admin
  actually files.
- **Agent access.** A read-only Rovo action, also exposed through
  the Atlassian MCP server, answers "what orphaned work is on this
  site?" with exposure and project impact included. Transferring
  deliberately stays in the UI, behind a human review step.

## Architecture

```
Jira global page (UI Kit, React 18)
        │  invoke()
        ▼
Resolver (CommonJS) ── asUser ──► Jira REST v3
        │                          search/jql · project/search
        │                          filter/search · dashboard/search
        │                          issue assignee · project/component lead
        │                          filter owner · dashboard bulk/edit
        │                          mypermissions · user search
        ├── KVS: ghostwork:audit    (last 100 entries)
        └── KVS: ghostwork:history  (last 26 snapshots)

Rovo action / MCP tool ──► same scan, read-only
Scheduled trigger (weekly, asApp) ──► snapshot only
```

| File | What it is |
| --- | --- |
| `manifest.yml` | Modules, scopes, runtime |
| `src/index.js` | Resolver, Rovo action, weekly trigger (CommonJS) |
| `src/lib/ghost.js` | Grouping, exposure scoring, plan, checklist, trend, CSV, audit. No Forge imports. |
| `src/frontend/index.jsx` | UI Kit global page |
| `test/ghost.test.mjs` | Unit tests for `src/lib/ghost.js` |

`npm run check` syntax-checks the backend and runs the tests. The
backend is CommonJS on purpose: `@forge/resolver`, `@forge/kvs` and
`@forge/api` ship CJS builds, and ESM imports of them broke resolver
invokes in a previous app.

## Security and privacy

- Runs entirely on Forge. No external servers, no egress, eligible
  for Runs on Atlassian. See `PRIVACY.md`.
- All REST calls run as the signed-in user, so Jira's own
  permissions decide what can be seen and moved. The only exception
  is the weekly snapshot scan, which has no user context and runs as
  the app; it stores totals and account ids only.
- Scopes are the minimum the features need and each is commented in
  `manifest.yml`: `storage:app`, `read:jira-work`, `write:jira-work`,
  `read:jira-user`, `manage:jira-project`.
- accountIds are validated before they reach a JQL string. Successor
  must be confirmed active. Every transfer is previewed, confirmed,
  and audit-logged with failures named.
- Stored data: audit entries (names, counts, failure reasons) and
  scan snapshots (totals, ghost account ids). No issue content is
  stored.

## Trying it on a site where nobody has left

A fresh site has no deactivated users, so the first scan correctly
finds nothing. The **Create demo data** button seeds three issues
labelled `ghostwork-demo`, assigned to you, in the first project on
the site. It fills in your accountId; scan yourself, select your
row, pick a teammate as successor, preview, transfer, and check the
audit log. Delete the three issues afterwards, or leave them — the
label makes them findable.

## Deploying (Windows, PowerShell)

Node, the Forge CLI and `forge login` are assumed to be set up
already. Never paste an API token into chat or a commit.

1. Clone this repository and open the folder.
   Check: `manifest.yml` exists in the project root.
2. Install dependencies:
   ```powershell
   cd ghostwork
   npm install
   ```
3. Register the app. This writes the real app ID into
   `manifest.yml`, replacing the placeholder:
   ```powershell
   forge register
   ```
   Pick the existing Developer Space when asked. After this step,
   never overwrite `manifest.yml` from a fresh copy again — the app ID
   in it is the only copy.
   Check: the last line of `manifest.yml` no longer contains
   `REPLACE-WITH-YOUR-APP-ID`.
4. Deploy and install:
   ```powershell
   forge deploy
   forge install --site <your-site>.atlassian.net --product jira
   ```
   Approve the scopes when prompted.
5. Open the site, then **Apps → GhostWork**. Create the demo data,
   scan your own accountId, preview a transfer to a teammate,
   confirm, and check the audit entry.
6. For judges, deploy to production and turn on sharing:
   ```powershell
   forge deploy -e production
   ```
   Then Developer Console → GhostWork → **Distribution** → Edit →
   **Sharing with anyone** → company `Zaigham Abbas`, support
   `zshahkazmi@gmail.com`, privacy policy from the ghostwork GitHub
   repo (`PRIVACY.md`) → Save → select Jira → copy the installation
   link.

## Limits, stated plainly

- **Reading everyone's filters and dashboards needs Jira admin.**
  Without it those two sections warn with the API's reason and the
  rest of the scan still works. Changing a filter or dashboard owner
  likewise needs admin or ownership; failures are listed per item.
- **Three offboarding steps have no usable API** — default
  assignees, automation-rule ownership, group/role removal. The
  preview checklist names them with where they live in Jira admin
  instead of pretending they are covered.
- **Caps:** one scan reads at most 500 open issues, lead roles of
  the first 100 projects, and 500 filters and 500 dashboards.
  Hitting a cap puts a warning on screen; transfer and rescan.
- **Transfers run with the clicker's permissions.** The preview
  pre-checks Assign Issues and Administer Projects per project, but
  the per-item result in the audit log is the truth.
- **No undo button.** Reversal is running the transfer back, which
  the audit log makes reconstructable. The preview says this before
  anything moves.
- The audit log keeps the last 100 transfers, at most 20 failure
  details each. Counts are always complete.

## Roadmap

Seat-cost estimate per ghost (deactivated-but-billed accounts are
the other half of this problem); a weekly digest to Slack or Teams
when new orphaned work appears; default-assignee and automation
ownership if Atlassian opens those APIs; per-ghost successor mapping
for large restructures, on top of the batch flow that ships today.

Built by Zaigham Abbas for Codegeist 2026.
