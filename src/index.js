// GhostWork backend: UI resolver, Rovo action, weekly scan.
//
// CommonJS throughout. @forge/resolver, @forge/kvs and @forge/api
// ship CJS builds; ESM imports of them broke resolver invokes in an
// earlier app, so this file does not use import syntax.
//
// Storage (Forge KVS, app-scoped, nothing leaves Atlassian):
//   ghostwork:audit    last 100 transfer entries, newest first
//   ghostwork:history  last 26 scan snapshots (totals + ghost ids)
'use strict';

const Resolver = require('@forge/resolver').default;
const { kvs } = require('@forge/kvs');
const api = require('@forge/api');
const {
  isValidAccountId,
  groupIssuesByAssignee,
  attachLeads,
  attachOwned,
  buildReport,
  summarise,
  projectImpact,
  buildChecklist,
  planTransfer,
  makeSnapshot,
  diffSnapshots,
  makeAuditEntry,
  mapPool,
} = require('./lib/ghost');

const AUDIT_KEY = 'ghostwork:audit';
const HISTORY_KEY = 'ghostwork:history';
const MAX_ISSUES_PER_SCAN = 500;
const MAX_PROJECTS_PER_SCAN = 100;
const MAX_OWNED_PER_SCAN = 500;
const MAX_HISTORY = 26;
const TRANSFER_CONCURRENCY = 8;

// Every call site builds its path with the api.route tag and passes
// user-supplied values as interpolations, which Forge URL-encodes.
// Interpolating a whole pre-built path string instead would encode
// the slashes and break the request, so there is deliberately no
// jira(pathString) helper here.
async function jira(route, options, asApp) {
  const client = asApp ? api.asApp() : api.asUser();
  const res = await client.requestJira(route, options);
  if (res.status === 204) return null;
  const text = await res.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch (e) { body = null; }
  }
  if (!res.ok) {
    const detail =
      (body && Array.isArray(body.errorMessages) && body.errorMessages.join('; ')) ||
      (body && body.errors && Object.values(body.errors).join('; ')) ||
      (body && body.message) ||
      '';
    const error = new Error(detail ? `Jira API ${res.status}: ${detail}` : `Jira API ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return body;
}

function jsonBody(value) {
  return {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  };
}

const ISSUE_FIELDS = 'summary,status,project,assignee,priority,duedate,created,updated';

async function searchOpenIssues(jql, asApp) {
  const issues = [];
  let nextPageToken = null;
  let truncated = false;
  do {
    const page = nextPageToken
      ? await jira(
          api.route`/rest/api/3/search/jql?jql=${jql}&fields=${ISSUE_FIELDS}&maxResults=100&nextPageToken=${nextPageToken}`,
          undefined, asApp)
      : await jira(
          api.route`/rest/api/3/search/jql?jql=${jql}&fields=${ISSUE_FIELDS}&maxResults=100`,
          undefined, asApp);
    issues.push(...(page.issues || []));
    nextPageToken = page.nextPageToken || null;
    truncated = Boolean(nextPageToken) && issues.length >= MAX_ISSUES_PER_SCAN;
  } while (nextPageToken && issues.length < MAX_ISSUES_PER_SCAN);
  return { issues: issues.slice(0, MAX_ISSUES_PER_SCAN), truncated };
}

// Owners whose active flag the payload did not carry are looked up
// individually rather than assumed active: a lead-only or
// filter-only ghost is otherwise invisible. A failed lookup (deleted
// user, no permission) counts as inactive — the role is orphaned
// either way, and hiding it would be the worse error.
async function resolveActiveFlags(items, idOf, activeOf, setActive, asApp) {
  const unknownIds = [...new Set(
    items.filter((item) => activeOf(item) === null).map(idOf))];
  if (!unknownIds.length) return;
  const lookups = await mapPool(unknownIds, TRANSFER_CONCURRENCY, (accountId) =>
    jira(api.route`/rest/api/3/user?accountId=${accountId}`, undefined, asApp));
  const activeById = {};
  lookups.forEach((result, i) => {
    activeById[unknownIds[i]] = result.ok ? result.value.active !== false : false;
  });
  for (const item of items) {
    if (activeOf(item) === null) setActive(item, activeById[idOf(item)]);
  }
}

// Project and component leads.
async function scanLeads(asApp, warnings) {
  let projects;
  try {
    const page = await jira(
      api.route`/rest/api/3/project/search?maxResults=${MAX_PROJECTS_PER_SCAN}&expand=lead`,
      undefined, asApp);
    projects = page.values || [];
    if (page.total > projects.length) {
      warnings.push(
        `Lead roles were checked in the first ${projects.length} of ${page.total} projects.`);
    }
  } catch (e) {
    warnings.push(`Project lead roles could not be read (${e.message}). Issue results are unaffected.`);
    return [];
  }

  const leads = [];
  for (const project of projects) {
    if (project.lead && project.lead.accountId) {
      leads.push({
        type: 'project',
        projectKey: project.key,
        projectId: project.id,
        name: project.name,
        leadAccountId: project.lead.accountId,
        leadName: project.lead.displayName,
        leadActive: typeof project.lead.active === 'boolean' ? project.lead.active : null,
      });
    }
  }

  const componentResults = await mapPool(projects, TRANSFER_CONCURRENCY, (project) =>
    jira(api.route`/rest/api/3/project/${project.key}/components`, undefined, asApp));
  componentResults.forEach((result, i) => {
    if (!result.ok) return; // team-managed projects often have no components endpoint data
    for (const component of result.value || []) {
      if (component.lead && component.lead.accountId) {
        leads.push({
          type: 'component',
          projectKey: projects[i].key,
          componentId: component.id,
          name: component.name,
          leadAccountId: component.lead.accountId,
          leadName: component.lead.displayName,
          leadActive: typeof component.lead.active === 'boolean' ? component.lead.active : null,
        });
      }
    }
  });

  await resolveActiveFlags(leads,
    (lead) => lead.leadAccountId,
    (lead) => lead.leadActive,
    (lead, active) => { lead.leadActive = active; },
    asApp);
  return leads;
}

// Saved filters and dashboards owned by each person. Both have
// ownership APIs (PUT /filter/{id}/owner, PUT /dashboard/bulk/edit);
// reading everyone's needs Jira admin, so a permission failure is a
// warning with the reason, not a silent gap.
async function scanOwned(asApp, warnings) {
  const owned = [];

  try {
    let startAt = 0;
    let total = Infinity;
    while (startAt < Math.min(total, MAX_OWNED_PER_SCAN)) {
      const page = await jira(
        api.route`/rest/api/3/filter/search?overrideSharePermissions=true&expand=owner&startAt=${startAt}&maxResults=50`,
        undefined, asApp);
      const values = page.values || [];
      total = typeof page.total === 'number' ? page.total : values.length;
      for (const filter of values) {
        if (filter.owner && filter.owner.accountId) {
          owned.push({
            kind: 'filter',
            id: String(filter.id),
            name: filter.name || `Filter ${filter.id}`,
            ownerAccountId: filter.owner.accountId,
            ownerName: filter.owner.displayName,
            ownerActive: typeof filter.owner.active === 'boolean' ? filter.owner.active : null,
          });
        }
      }
      if (!values.length) break;
      startAt += values.length;
    }
    if (total > MAX_OWNED_PER_SCAN) {
      warnings.push(`Filters were checked up to the first ${MAX_OWNED_PER_SCAN} of ${total}.`);
    }
  } catch (e) {
    warnings.push(
      `Saved filters could not be read (${e.message}). Reading every filter needs Jira admin; issue and lead results are unaffected.`);
  }

  try {
    let startAt = 0;
    let total = Infinity;
    while (startAt < Math.min(total, MAX_OWNED_PER_SCAN)) {
      const page = await jira(
        api.route`/rest/api/3/dashboard/search?expand=owner&startAt=${startAt}&maxResults=50`,
        undefined, asApp);
      const values = page.values || [];
      total = typeof page.total === 'number' ? page.total : values.length;
      for (const dashboard of values) {
        if (dashboard.owner && dashboard.owner.accountId) {
          owned.push({
            kind: 'dashboard',
            id: String(dashboard.id),
            name: dashboard.name || `Dashboard ${dashboard.id}`,
            ownerAccountId: dashboard.owner.accountId,
            ownerName: dashboard.owner.displayName,
            ownerActive: typeof dashboard.owner.active === 'boolean' ? dashboard.owner.active : null,
          });
        }
      }
      if (!values.length) break;
      startAt += values.length;
    }
    if (total > MAX_OWNED_PER_SCAN) {
      warnings.push(`Dashboards were checked up to the first ${MAX_OWNED_PER_SCAN} of ${total}.`);
    }
  } catch (e) {
    warnings.push(
      `Dashboards could not be read (${e.message}). Issue and lead results are unaffected.`);
  }

  await resolveActiveFlags(owned,
    (item) => item.ownerAccountId,
    (item) => item.ownerActive,
    (item, active) => { item.ownerActive = active; },
    asApp);
  return owned;
}

// accountId null  -> site scan: deactivated owners only.
// accountId given -> one person's open work, active or not. This is
// how the transfer flow is tried on a site where nobody has been
// deactivated yet.
async function scan(accountId, asApp) {
  const warnings = [];
  const jql = accountId
    ? `assignee = "${accountId}" AND statusCategory != Done ORDER BY updated DESC`
    : 'assignee in inactiveUsers() AND statusCategory != Done ORDER BY updated DESC';
  const { issues, truncated } = await searchOpenIssues(jql, asApp);
  if (truncated) {
    warnings.push(
      `Stopped at ${MAX_ISSUES_PER_SCAN} open issues. Transfer what is shown, then rescan.`);
  }
  const [leads, owned] = await Promise.all([
    scanLeads(asApp, warnings),
    scanOwned(asApp, warnings),
  ]);
  const relevantLeads = accountId
    ? leads.filter((lead) => lead.leadAccountId === accountId)
    : leads.filter((lead) => lead.leadActive === false);
  const relevantOwned = accountId
    ? owned.filter((item) => item.ownerAccountId === accountId)
    : owned.filter((item) => item.ownerActive === false);
  const byUser = attachOwned(
    attachLeads(groupIssuesByAssignee(issues), relevantLeads), relevantOwned);
  const report = buildReport(byUser);
  return {
    report,
    totals: summarise(report),
    projects: projectImpact(report),
    warnings,
    scannedAt: new Date().toISOString(),
    mode: accountId ? 'manual' : 'inactive',
  };
}

// Snapshot history powers the trend line. A new entry is stored
// when totals changed or the last one is over an hour old, so
// rescanning in a loop does not flood the history.
async function recordSnapshot(report) {
  try {
    const history = (await kvs.get(HISTORY_KEY)) || [];
    const snapshot = makeSnapshot(report);
    const last = history[0];
    const changed = !last ||
      JSON.stringify(last.totals) !== JSON.stringify(snapshot.totals) ||
      JSON.stringify(last.ghostIds) !== JSON.stringify(snapshot.ghostIds);
    const stale = !last || Date.now() - Date.parse(last.at) > 60 * 60 * 1000;
    if (changed || stale) {
      history.unshift(snapshot);
      await kvs.set(HISTORY_KEY, history.slice(0, MAX_HISTORY));
      return history.slice(0, MAX_HISTORY);
    }
    return history;
  } catch (e) {
    return [];
  }
}

function trendOf(history) {
  if (!history || history.length < 2) return null;
  return diffSnapshots(history[1], history[0]);
}

const resolver = new Resolver();

resolver.define('scanGhosts', async (req) => {
  const accountId = req.payload && req.payload.accountId;
  if (accountId && !isValidAccountId(accountId)) {
    throw new Error('That does not look like an Atlassian accountId.');
  }
  const result = await scan(accountId || null, false);
  if (!accountId) {
    const history = await recordSnapshot(result.report);
    result.trend = trendOf(history);
    result.history = history.slice(0, 8);
  }
  return result;
});

resolver.define('searchUsers', async (req) => {
  const query = ((req.payload && req.payload.query) || '').trim();
  if (query.length < 2) return [];
  const users = await jira(
    api.route`/rest/api/3/user/search?query=${query}&maxResults=10`);
  return (users || [])
    .filter((user) => user.accountType !== 'app')
    .map((user) => ({
      accountId: user.accountId,
      displayName: user.displayName,
      active: user.active !== false,
    }));
});

// Permission pre-check for the preview: can the person clicking
// actually assign issues and administer the projects involved?
// Advisory only — the transfer still reports per-item failures.
async function permissionWarnings(plan) {
  const warnings = [];
  const projectKeys = [...new Set(plan.rows.flatMap((row) => row.projects))];
  const checks = await mapPool(projectKeys, TRANSFER_CONCURRENCY, (projectKey) =>
    jira(api.route`/rest/api/3/mypermissions?permissions=ASSIGN_ISSUE,ADMINISTER_PROJECTS&projectKey=${projectKey}`));
  checks.forEach((result, i) => {
    if (!result.ok) return; // advisory check; silence beats noise
    const permissions = result.value.permissions || {};
    const assign = permissions.ASSIGN_ISSUE && permissions.ASSIGN_ISSUE.havePermission;
    const administer = permissions.ADMINISTER_PROJECTS && permissions.ADMINISTER_PROJECTS.havePermission;
    if (!assign) {
      warnings.push(`You may not have Assign Issues permission in ${projectKeys[i]}; those issues will fail and be listed.`);
    }
    if (!administer) {
      warnings.push(`You may not administer ${projectKeys[i]}; lead roles there will fail and be listed.`);
    }
  });
  return warnings;
}

async function assertSuccessor(toAccountId, toName) {
  if (!isValidAccountId(toAccountId)) {
    throw new Error('Pick a successor first.');
  }
  // Transferring work onto another deactivated account would just
  // move the problem. Only a confirmed-inactive successor is
  // refused; a failed lookup does not block the transfer.
  const successor = await jira(api.route`/rest/api/3/user?accountId=${toAccountId}`)
    .catch(() => null);
  if (successor && successor.active === false) {
    throw new Error(`${toName || 'That user'} is deactivated. Pick an active successor.`);
  }
}

function cleanMappings(payload) {
  const mappings = (payload && payload.mappings) || [];
  const seen = new Set();
  const clean = [];
  for (const mapping of mappings) {
    if (!mapping || !isValidAccountId(mapping.fromAccountId)) continue;
    if (seen.has(mapping.fromAccountId)) continue;
    seen.add(mapping.fromAccountId);
    clean.push({
      fromAccountId: mapping.fromAccountId,
      fromName: mapping.fromName || mapping.fromAccountId,
    });
  }
  if (!clean.length) throw new Error('Select at least one person to transfer from.');
  if (clean.length > 25) throw new Error('Transfer at most 25 people in one batch.');
  return clean;
}

// Dry run. Re-scans every selected person so the preview shows what
// would move now, not what the page loaded earlier. Touches nothing.
resolver.define('previewTransfer', async (req) => {
  const { toAccountId, toName } = req.payload || {};
  const mappings = cleanMappings(req.payload);
  await assertSuccessor(toAccountId, toName);
  // Same-person successor is allowed for preview only: on a
  // single-user site (judges included) it is the only way to see
  // the dry run at all. Execution stays blocked in transferBatch.
  const previewOnly = mappings.some(
    (mapping) => mapping.fromAccountId === toAccountId);
  const ghosts = [];
  for (const mapping of mappings) {
    const result = await scan(mapping.fromAccountId, false);
    const ghost = result.report.find((user) => user.accountId === mapping.fromAccountId);
    ghosts.push(ghost || {
      accountId: mapping.fromAccountId,
      displayName: mapping.fromName,
      openIssues: 0, byProject: {}, leadRoles: [], filters: [], dashboards: [],
    });
  }
  const plan = planTransfer(ghosts);
  return {
    plan,
    checklists: ghosts.map((ghost) => ({
      accountId: ghost.accountId,
      displayName: ghost.displayName,
      steps: buildChecklist(ghost),
    })),
    permissionWarnings: await permissionWarnings(plan),
    previewOnly,
    previewOnlyMessage: previewOnly
      ? 'Successor is the same person — preview only. Add a teammate to execute.'
      : null,
    previewedAt: new Date().toISOString(),
  };
});

async function transferIssues(issueKeys, toAccountId) {
  const results = await mapPool(issueKeys, TRANSFER_CONCURRENCY, (key) =>
    jira(api.route`/rest/api/3/issue/${key}/assignee`,
      { method: 'PUT', ...jsonBody({ accountId: toAccountId }) }));
  const failures = [];
  let transferred = 0;
  results.forEach((result, i) => {
    if (result.ok) transferred++;
    else failures.push({ target: issueKeys[i], reason: result.error.message });
  });
  return { transferred, failures };
}

async function transferLeadRoles(leadRoles, toAccountId) {
  const results = await mapPool(leadRoles, TRANSFER_CONCURRENCY, (role) =>
    role.type === 'project'
      ? jira(api.route`/rest/api/3/project/${role.projectId}`,
          { method: 'PUT', ...jsonBody({ leadAccountId: toAccountId }) })
      : jira(api.route`/rest/api/3/component/${role.componentId}`,
          { method: 'PUT', ...jsonBody({ leadAccountId: toAccountId, assigneeType: 'COMPONENT_LEAD' }) }));
  const failures = [];
  let transferred = 0;
  results.forEach((result, i) => {
    if (result.ok) transferred++;
    else {
      failures.push({
        target: `${leadRoles[i].type} lead "${leadRoles[i].name}" (${leadRoles[i].projectKey})`,
        reason: result.error.message,
      });
    }
  });
  return { transferred, failures };
}

async function transferFilters(filters, toAccountId) {
  const results = await mapPool(filters, TRANSFER_CONCURRENCY, (filter) =>
    jira(api.route`/rest/api/3/filter/${filter.id}/owner`,
      { method: 'PUT', ...jsonBody({ accountId: toAccountId }) }));
  const failures = [];
  let transferred = 0;
  results.forEach((result, i) => {
    if (result.ok) transferred++;
    else failures.push({ target: `filter "${filters[i].name}"`, reason: result.error.message });
  });
  return { transferred, failures };
}

// Dashboard ownership moves through the bulk-edit endpoint, one
// call for the lot; per-dashboard errors come back in entityErrors.
async function transferDashboards(dashboards, toAccountId) {
  if (!dashboards.length) return { transferred: 0, failures: [] };
  try {
    const result = await jira(api.route`/rest/api/3/dashboard/bulk/edit`, {
      method: 'PUT',
      ...jsonBody({
        action: 'changeOwner',
        entityIds: dashboards.map((dashboard) => Number(dashboard.id)),
        extendAdminPermissions: true,
        changeOwnerDetails: { autofixName: false, newOwner: toAccountId },
      }),
    });
    const errors = (result && result.entityErrors) || {};
    const failures = [];
    let transferred = 0;
    for (const dashboard of dashboards) {
      const error = errors[dashboard.id] || errors[Number(dashboard.id)];
      if (error) {
        failures.push({
          target: `dashboard "${dashboard.name}"`,
          reason: typeof error === 'string' ? error : JSON.stringify(error),
        });
      } else transferred++;
    }
    return { transferred, failures };
  } catch (e) {
    return {
      transferred: 0,
      failures: dashboards.map((dashboard) => ({
        target: `dashboard "${dashboard.name}"`, reason: e.message,
      })),
    };
  }
}

// One person's transfer. Re-scans at transfer time and is safe to
// re-run: anything already moved simply is not in the fresh scan.
async function transferOne(mapping, toAccountId, toName, actor, batchId) {
  const before = await scan(mapping.fromAccountId, false);
  const ghost = before.report.find((user) => user.accountId === mapping.fromAccountId) || {
    issueKeys: [], leadRoles: [], filters: [], dashboards: [],
  };
  const issues = await transferIssues(ghost.issueKeys, toAccountId);
  const roles = await transferLeadRoles(ghost.leadRoles, toAccountId);
  const filters = await transferFilters(ghost.filters, toAccountId);
  const dashboards = await transferDashboards(ghost.dashboards, toAccountId);

  let issuesRemaining = null;
  try {
    const after = await searchOpenIssues(
      `assignee = "${mapping.fromAccountId}" AND statusCategory != Done`, false);
    issuesRemaining = after.issues.length;
  } catch (e) { /* the transfer result stands without the recount */ }

  return makeAuditEntry({
    batchId,
    actor,
    fromAccountId: mapping.fromAccountId,
    fromName: mapping.fromName,
    toAccountId,
    toName,
    issuesTransferred: issues.transferred,
    issuesFailed: issues.failures.length,
    leadRolesTransferred: roles.transferred,
    leadRolesFailed: roles.failures.length,
    filtersTransferred: filters.transferred,
    filtersFailed: filters.failures.length,
    dashboardsTransferred: dashboards.transferred,
    dashboardsFailed: dashboards.failures.length,
    issuesRemaining,
    failures: [
      ...issues.failures, ...roles.failures,
      ...filters.failures, ...dashboards.failures,
    ],
  });
}

resolver.define('transferBatch', async (req) => {
  const { toAccountId, toName } = req.payload || {};
  const mappings = cleanMappings(req.payload);
  await assertSuccessor(toAccountId, toName);
  if (mappings.some((mapping) => mapping.fromAccountId === toAccountId)) {
    throw new Error(
      'Successor is the same person — preview only. Add a teammate to execute.');
  }
  const me = await jira(api.route`/rest/api/3/myself`).catch(() => null);
  const actor = me ? me.displayName : 'unknown';
  const batchId = 'batch-' + Date.now();

  // People are processed one at a time; requests inside each
  // person's transfer run eight at a time. One person's failure
  // never blocks the rest of the batch.
  const entries = [];
  for (const mapping of mappings) {
    try {
      entries.push(await transferOne(mapping, toAccountId, toName, actor, batchId));
    } catch (e) {
      entries.push(makeAuditEntry({
        batchId, actor,
        fromAccountId: mapping.fromAccountId,
        fromName: mapping.fromName,
        toAccountId, toName,
        failures: [{ target: mapping.fromName, reason: e.message }],
      }));
    }
  }

  let audit = [];
  let auditSaved = true;
  try {
    audit = (await kvs.get(AUDIT_KEY)) || [];
    audit = [...entries, ...audit].slice(0, 100);
    await kvs.set(AUDIT_KEY, audit);
  } catch (e) {
    // The transfers already happened; a storage failure must not
    // make the UI report the whole batch as failed.
    auditSaved = false;
    audit = [...entries, ...audit];
  }

  const refreshed = await scan(null, false).catch(() => null);
  let history = [];
  if (refreshed) history = await recordSnapshot(refreshed.report);
  return {
    batchId,
    entries,
    auditSaved,
    audit: audit.slice(0, 20),
    report: refreshed ? refreshed.report : null,
    totals: refreshed ? refreshed.totals : null,
    projects: refreshed ? refreshed.projects : null,
    warnings: refreshed ? refreshed.warnings : [],
    trend: trendOf(history),
    history: history.slice(0, 8),
  };
});

resolver.define('getAudit', async () => {
  const audit = (await kvs.get(AUDIT_KEY)) || [];
  const history = (await kvs.get(HISTORY_KEY)) || [];
  return {
    audit: audit.slice(0, 20),
    history: history.slice(0, 8),
    trend: trendOf(history),
  };
});

// Seeds three labelled issues assigned to the current user, so the
// manual scan + transfer flow can be exercised on a site with no
// deactivated users. The label makes them easy to delete afterwards.
const DEMO_SUMMARIES = [
  '[ghostwork-demo] Renew vendor contract',
  '[ghostwork-demo] Board filter still owned by leaver',
  '[ghostwork-demo] Q1 access review approval',
];

resolver.define('seedDemo', async () => {
  const me = await jira(api.route`/rest/api/3/myself`);
  const page = await jira(api.route`/rest/api/3/project/search?maxResults=20`);
  const project = (page.values || [])[0];
  if (!project) {
    throw new Error('No project on this site yet. Create a Jira project, then seed demo data.');
  }
  const meta = await jira(
    api.route`/rest/api/3/issue/createmeta?projectKeys=${project.key}&expand=projects.issuetypes`);
  const issueTypes = (meta.projects && meta.projects[0] && meta.projects[0].issuetypes) || [];
  const issueType = issueTypes.find((type) => !type.subtask) || issueTypes[0];
  if (!issueType) {
    throw new Error(`Project ${project.key} exposes no issue type this app can create.`);
  }

  const created = [];
  const failures = [];
  const assignFailures = [];
  for (const summary of DEMO_SUMMARIES) {
    let issue;
    try {
      // No assignee in the create payload: many projects (DEMO
      // included) keep assignee off the create screen, and Jira
      // then rejects the whole create with "Field 'assignee'
      // cannot be set". Create first, assign after.
      issue = await jira(api.route`/rest/api/3/issue`, {
        method: 'POST',
        ...jsonBody({
          fields: {
            project: { key: project.key },
            issuetype: { id: issueType.id },
            summary,
            labels: ['ghostwork-demo'],
          },
        }),
      });
    } catch (e) {
      failures.push(e.message);
      continue;
    }
    created.push(issue.key);
    try {
      await jira(api.route`/rest/api/3/issue/${issue.key}/assignee`, {
        method: 'PUT',
        ...jsonBody({ accountId: me.accountId }),
      });
    } catch (e) {
      // The issue exists but is unassigned, so a self-scan will
      // not find it. Say so instead of implying full success.
      assignFailures.push({ key: issue.key, reason: e.message });
    }
  }
  if (!created.length) {
    throw new Error(`Could not create demo issues in ${project.key}: ${failures[0]}`);
  }
  return {
    created,
    failed: failures.length,
    assigned: created.length - assignFailures.length,
    assignFailures,
    projectKey: project.key,
    yourAccountId: me.accountId,
    yourName: me.displayName,
  };
});

exports.handler = resolver.getDefinitions();

// Rovo action, also exposed through the Atlassian MCP server.
// Read-only: it reports orphaned work, it never transfers anything.
exports.listOrphanedWork = async () => {
  const result = await scan(null, false);
  return {
    scannedAt: result.scannedAt,
    totals: result.totals,
    warnings: result.warnings,
    projects: result.projects,
    people: result.report.map((user) => ({
      name: user.displayName,
      accountId: user.accountId,
      exposure: user.risk,
      openIssues: user.openIssues,
      openIssuesByProject: user.byProject,
      leadRoles: user.leadRoles.map((role) => ({
        type: role.type, name: role.name, projectKey: role.projectKey,
      })),
      filters: user.filters.map((filter) => filter.name),
      dashboards: user.dashboards.map((dashboard) => dashboard.name),
    })),
  };
};

// Scheduled triggers have no user context, so this scan runs as the
// app. It only stores a snapshot; the dashboard rescans live.
exports.weeklyScan = async () => {
  try {
    const result = await scan(null, true);
    await recordSnapshot(result.report);
  } catch (e) {
    console.error('GhostWork weekly scan failed:', e.message);
  }
};
