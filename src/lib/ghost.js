// Pure report logic for GhostWork. No Forge imports, so this file
// unit-tests with plain node (see test/ghost.test.mjs).
//
// Everything here is deterministic: counts come from Jira REST/JQL
// results, and the exposure score is a published points table
// (scoreGhost), not a model. If a number is on screen, this file
// can show its working.
'use strict';

// Atlassian accountIds look like "712020:8f3a..." or a plain hex/UUID
// string. Anything else is rejected before it reaches a JQL string.
function isValidAccountId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{2,127}$/.test(id);
}

function emptyUser(accountId, displayName, active) {
  return {
    accountId,
    displayName: displayName || accountId,
    active: active !== false,
    issues: [],
    byProject: {},
    leadRoles: [],
    filters: [],
    dashboards: [],
  };
}

function groupIssuesByAssignee(issues) {
  const byUser = {};
  for (const issue of issues || []) {
    const fields = issue.fields || {};
    const assignee = fields.assignee;
    if (!assignee || !assignee.accountId) continue;
    const user = byUser[assignee.accountId] ||
      (byUser[assignee.accountId] =
        emptyUser(assignee.accountId, assignee.displayName, assignee.active));
    const project = (fields.project && fields.project.key) || 'UNKNOWN';
    user.issues.push({
      key: issue.key,
      summary: fields.summary || '',
      status: (fields.status && fields.status.name) || '',
      project,
      priority: (fields.priority && fields.priority.name) || '',
      dueDate: fields.duedate || null,
      created: fields.created || null,
      updated: fields.updated || null,
    });
    user.byProject[project] = (user.byProject[project] || 0) + 1;
  }
  return byUser;
}

// leads: [{ type: 'project'|'component', projectKey, projectId?,
//           componentId?, name, leadAccountId, leadName, leadActive }]
function attachLeads(byUser, leads) {
  for (const lead of leads || []) {
    if (!lead.leadAccountId) continue;
    const user = byUser[lead.leadAccountId] ||
      (byUser[lead.leadAccountId] =
        emptyUser(lead.leadAccountId, lead.leadName, lead.leadActive));
    user.leadRoles.push(lead);
  }
  return byUser;
}

// owned: [{ kind: 'filter'|'dashboard', id, name,
//           ownerAccountId, ownerName, ownerActive }]
// Filters and dashboards are the quiet breakage in offboarding: a
// board fed by a leaver's filter, a dashboard nobody else can edit.
function attachOwned(byUser, owned) {
  for (const item of owned || []) {
    if (!item.ownerAccountId) continue;
    const user = byUser[item.ownerAccountId] ||
      (byUser[item.ownerAccountId] =
        emptyUser(item.ownerAccountId, item.ownerName, item.ownerActive));
    if (item.kind === 'filter') user.filters.push(item);
    else if (item.kind === 'dashboard') user.dashboards.push(item);
  }
  return byUser;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_DAYS = 90;

// Exposure score, 0-100. Points table (caps stop one huge backlog
// from drowning every other signal):
//   overdue issue            8 each, cap 32
//   Highest / High priority  6 / 3 each, cap 18
//   untouched for 90+ days   2 each, cap 10
//   lead role               10 each, cap 20
//   owned filter             6 each, cap 12
//   owned dashboard          6 each, cap 12
//   open issue               1 each, cap 10
// Bands: 60+ Critical, 35+ High, 15+ Medium, otherwise Low.
// Reasons are returned alongside so the UI can explain every point.
function scoreGhost(user, now) {
  const at = now ? new Date(now).getTime() : Date.now();
  const issues = user.issues || [];
  const overdue = issues.filter((issue) =>
    issue.dueDate && new Date(issue.dueDate).getTime() < at);
  const highest = issues.filter((issue) => issue.priority === 'Highest');
  const high = issues.filter((issue) => issue.priority === 'High');
  const stale = issues.filter((issue) =>
    issue.updated && at - new Date(issue.updated).getTime() > STALE_DAYS * DAY_MS);
  const leadRoles = user.leadRoles || [];
  const filters = user.filters || [];
  const dashboards = user.dashboards || [];

  const parts = [
    { points: Math.min(overdue.length * 8, 32),
      reason: overdue.length ? `${overdue.length} overdue issue${overdue.length === 1 ? '' : 's'}` : null },
    { points: Math.min(highest.length * 6 + high.length * 3, 18),
      reason: highest.length || high.length
        ? `${highest.length + high.length} high-priority issue${highest.length + high.length === 1 ? '' : 's'}` : null },
    { points: Math.min(stale.length * 2, 10),
      reason: stale.length ? `${stale.length} untouched for ${STALE_DAYS}+ days` : null },
    { points: Math.min(leadRoles.length * 10, 20),
      reason: leadRoles.length ? `${leadRoles.length} lead role${leadRoles.length === 1 ? '' : 's'}` : null },
    { points: Math.min(filters.length * 6, 12),
      reason: filters.length ? `${filters.length} owned filter${filters.length === 1 ? '' : 's'}` : null },
    { points: Math.min(dashboards.length * 6, 12),
      reason: dashboards.length ? `${dashboards.length} owned dashboard${dashboards.length === 1 ? '' : 's'}` : null },
    { points: Math.min(issues.length, 10),
      reason: issues.length ? `${issues.length} open issue${issues.length === 1 ? '' : 's'}` : null },
  ];
  const score = Math.min(100, parts.reduce((sum, part) => sum + part.points, 0));
  const band = score >= 60 ? 'Critical' : score >= 35 ? 'High' : score >= 15 ? 'Medium' : 'Low';
  return { score, band, reasons: parts.filter((part) => part.reason).map((part) => part.reason) };
}

function buildReport(byUser, now) {
  return Object.values(byUser)
    .map((user) => ({
      accountId: user.accountId,
      displayName: user.displayName,
      active: user.active,
      openIssues: user.issues.length,
      byProject: user.byProject,
      issueKeys: user.issues.map((issue) => issue.key),
      issues: user.issues,
      leadRoles: user.leadRoles || [],
      filters: user.filters || [],
      dashboards: user.dashboards || [],
      risk: scoreGhost(user, now),
    }))
    .filter((user) =>
      user.openIssues > 0 || user.leadRoles.length > 0 ||
      user.filters.length > 0 || user.dashboards.length > 0)
    .sort((a, b) =>
      b.risk.score - a.risk.score ||
      b.openIssues - a.openIssues ||
      a.displayName.localeCompare(b.displayName));
}

function summarise(report) {
  return {
    ghosts: report.length,
    orphanedIssues: report.reduce((sum, user) => sum + user.openIssues, 0),
    leadRoles: report.reduce((sum, user) => sum + user.leadRoles.length, 0),
    filters: report.reduce((sum, user) => sum + user.filters.length, 0),
    dashboards: report.reduce((sum, user) => sum + user.dashboards.length, 0),
    critical: report.filter((user) => user.risk && user.risk.band === 'Critical').length,
  };
}

// Which projects carry the damage, worst first.
function projectImpact(report) {
  const byProject = {};
  const bucket = (key) => byProject[key] || (byProject[key] = {
    projectKey: key, orphanedIssues: 0, ghostLeads: 0, people: {},
  });
  for (const user of report || []) {
    for (const [key, count] of Object.entries(user.byProject || {})) {
      const project = bucket(key);
      project.orphanedIssues += count;
      project.people[user.accountId] = user.displayName;
    }
    for (const role of user.leadRoles || []) {
      const project = bucket(role.projectKey);
      project.ghostLeads += 1;
      project.people[user.accountId] = user.displayName;
    }
  }
  return Object.values(byProject)
    .map((project) => ({
      projectKey: project.projectKey,
      orphanedIssues: project.orphanedIssues,
      ghostLeads: project.ghostLeads,
      people: Object.values(project.people),
    }))
    .sort((a, b) =>
      (b.orphanedIssues + b.ghostLeads * 10) - (a.orphanedIssues + a.ghostLeads * 10) ||
      a.projectKey.localeCompare(b.projectKey));
}

// The eight offboarding steps, marked by what GhostWork can do.
// Auto steps show counts; manual steps say where in Jira admin they
// live, so the checklist stays useful where the API stops.
function buildChecklist(ghost) {
  const auto = (label, count) => ({
    label, mode: 'auto', count,
    detail: count ? `${count} found — transferred by GhostWork` : 'None found',
  });
  return [
    auto('Reassign open issues', ghost.openIssues || 0),
    auto('Replace project lead roles',
      (ghost.leadRoles || []).filter((role) => role.type === 'project').length),
    auto('Replace component lead roles',
      (ghost.leadRoles || []).filter((role) => role.type === 'component').length),
    auto('Transfer saved filters', (ghost.filters || []).length),
    auto('Transfer dashboards', (ghost.dashboards || []).length),
    { label: 'Check default assignees', mode: 'manual', count: null,
      detail: 'Project settings, Details and Components. No API reads this reliably.' },
    { label: 'Check automation rules owned by the leaver', mode: 'manual', count: null,
      detail: 'Jira settings, System, Automation. Rules keep running as their owner.' },
    { label: 'Remove from groups and project roles', mode: 'manual', count: null,
      detail: 'Atlassian admin, Users, and each project People page. Do this last, after the transfer.' },
  ];
}

// Dry-run plan for a batch: what would move, per person and in
// total, before anything is touched.
function planTransfer(ghosts) {
  const rows = (ghosts || []).map((ghost) => ({
    accountId: ghost.accountId,
    displayName: ghost.displayName,
    issues: ghost.openIssues || 0,
    leadRoles: (ghost.leadRoles || []).length,
    filters: (ghost.filters || []).length,
    dashboards: (ghost.dashboards || []).length,
    projects: Object.keys(ghost.byProject || {}),
  }));
  const totals = rows.reduce((sum, row) => ({
    people: sum.people + 1,
    issues: sum.issues + row.issues,
    leadRoles: sum.leadRoles + row.leadRoles,
    filters: sum.filters + row.filters,
    dashboards: sum.dashboards + row.dashboards,
  }), { people: 0, issues: 0, leadRoles: 0, filters: 0, dashboards: 0 });
  return { rows, totals };
}

function makeSnapshot(report, at) {
  return {
    at: at || new Date().toISOString(),
    totals: summarise(report),
    ghostIds: (report || []).map((user) => user.accountId),
  };
}

function diffSnapshots(previous, current) {
  if (!previous || !current) return null;
  const before = new Set(previous.ghostIds || []);
  const after = new Set(current.ghostIds || []);
  return {
    since: previous.at,
    ghostsDelta: current.totals.ghosts - previous.totals.ghosts,
    issuesDelta: current.totals.orphanedIssues - previous.totals.orphanedIssues,
    newGhosts: [...after].filter((id) => !before.has(id)).length,
    clearedGhosts: [...before].filter((id) => !after.has(id)).length,
  };
}

function csvCell(value) {
  const text = String(value == null ? '' : value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function reportToCsv(report) {
  const header = ['person', 'account_id', 'status', 'exposure_score', 'exposure_band',
    'open_issues', 'projects', 'lead_roles', 'filters', 'dashboards', 'risk_reasons'];
  const lines = [header.join(',')];
  for (const user of report || []) {
    lines.push([
      user.displayName,
      user.accountId,
      user.active ? 'active' : 'deactivated',
      user.risk ? user.risk.score : '',
      user.risk ? user.risk.band : '',
      user.openIssues,
      Object.entries(user.byProject || {}).map(([k, v]) => `${k}:${v}`).join(' '),
      (user.leadRoles || []).map((role) => `${role.type} lead ${role.name} (${role.projectKey})`).join('; '),
      (user.filters || []).map((filter) => filter.name).join('; '),
      (user.dashboards || []).map((dashboard) => dashboard.name).join('; '),
      user.risk ? user.risk.reasons.join('; ') : '',
    ].map(csvCell).join(','));
  }
  return lines.join('\n');
}

const MAX_FAILURES_KEPT = 20;

function makeAuditEntry(input) {
  const at = input.now || new Date().toISOString();
  return {
    id: 'audit-' + Date.parse(at) + '-' + Math.floor(Math.random() * 1e6),
    at,
    batchId: input.batchId || null,
    actor: input.actor || 'unknown',
    fromAccountId: input.fromAccountId,
    fromName: input.fromName || input.fromAccountId,
    toAccountId: input.toAccountId,
    toName: input.toName || input.toAccountId,
    issuesTransferred: input.issuesTransferred || 0,
    issuesFailed: input.issuesFailed || 0,
    leadRolesTransferred: input.leadRolesTransferred || 0,
    leadRolesFailed: input.leadRolesFailed || 0,
    filtersTransferred: input.filtersTransferred || 0,
    filtersFailed: input.filtersFailed || 0,
    dashboardsTransferred: input.dashboardsTransferred || 0,
    dashboardsFailed: input.dashboardsFailed || 0,
    issuesRemaining: input.issuesRemaining == null ? null : input.issuesRemaining,
    failures: (input.failures || []).slice(0, MAX_FAILURES_KEPT),
  };
}

// Runs fn over items with a fixed number in flight. Never rejects:
// each slot resolves to { ok, value } or { ok: false, error }, in
// input order, so callers can count partial failures exactly.
async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { ok: true, value: await fn(items[index], index) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

module.exports = {
  isValidAccountId,
  groupIssuesByAssignee,
  attachLeads,
  attachOwned,
  scoreGhost,
  buildReport,
  summarise,
  projectImpact,
  buildChecklist,
  planTransfer,
  makeSnapshot,
  diffSnapshots,
  reportToCsv,
  makeAuditEntry,
  mapPool,
};
