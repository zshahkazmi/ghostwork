import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isValidAccountId,
  groupIssuesByAssignee,
  attachLeads,
  buildReport,
  summarise,
  makeAuditEntry,
  mapPool,
} = require('../src/lib/ghost.js');

const issue = (key, project, assignee) => ({
  key,
  fields: {
    summary: key,
    status: { name: 'To Do' },
    project: { key: project },
    assignee,
  },
});
const gary = { accountId: 'u1', displayName: 'Gone Gary', active: false };
const lisa = { accountId: 'u2', displayName: 'Left Lisa', active: false };

const byUser = groupIssuesByAssignee([
  issue('PROOF-1', 'PROOF', gary),
  issue('PROOF-2', 'PROOF', gary),
  issue('OPS-9', 'OPS', gary),
  issue('OPS-10', 'OPS', null), // unassigned: ignored
  { key: 'OPS-11' }, // malformed payload: ignored, not a crash
]);
assert.equal(byUser.u1.issues.length, 3);
assert.deepEqual(byUser.u1.byProject, { PROOF: 2, OPS: 1 });
assert.equal(byUser.u1.active, false);
assert.deepEqual(groupIssuesByAssignee(undefined), {});

attachLeads(byUser, [
  { type: 'project', projectKey: 'PROOF', name: 'ProofBoard Demo', leadAccountId: 'u1', leadName: 'Gone Gary', leadActive: false },
  // Lisa owns no issues, only a lead role. She must still appear.
  { type: 'component', projectKey: 'OPS', name: 'Backend', leadAccountId: 'u2', leadName: 'Left Lisa', leadActive: false },
  { type: 'project', projectKey: 'OPS', name: 'Ops', leadAccountId: null },
]);
const report = buildReport(byUser);
assert.equal(report.length, 2);
assert.equal(report[0].accountId, 'u1'); // most open issues first
assert.equal(report[0].leadRoles.length, 1);
assert.equal(report[1].accountId, 'u2');
assert.equal(report[1].openIssues, 0);
assert.deepEqual(summarise(report), { ghosts: 2, orphanedIssues: 3, leadRoles: 2, filters: 0, dashboards: 0, critical: 0 });
assert.deepEqual(summarise([]), { ghosts: 0, orphanedIssues: 0, leadRoles: 0, filters: 0, dashboards: 0, critical: 0 });

// Equal issue counts: more lead roles first, then name, so the order
// is stable between scans.
const tied = buildReport(attachLeads(groupIssuesByAssignee([
  issue('A-1', 'A', { accountId: 'u3', displayName: 'Zed', active: false }),
  issue('A-2', 'A', { accountId: 'u4', displayName: 'Amy', active: false }),
]), [
  { type: 'project', projectKey: 'A', name: 'A', leadAccountId: 'u3', leadName: 'Zed', leadActive: false },
]));
assert.deepEqual(tied.map((u) => u.accountId), ['u3', 'u4']);

const entry = makeAuditEntry({
  actor: 'admin',
  fromAccountId: 'u1',
  toAccountId: 'u9',
  issuesTransferred: 3,
  issuesFailed: 1,
  leadRolesFailed: 2,
  failures: Array.from({ length: 25 }, (_, i) => ({ target: `X-${i}`, reason: 'nope' })),
  now: '2026-12-22T00:00:00.000Z',
});
assert.equal(entry.issuesTransferred, 3);
assert.equal(entry.leadRolesFailed, 2);
assert.equal(entry.failures.length, 20); // list capped, counts are not
assert.equal(entry.issuesRemaining, null);
assert.ok(entry.id.startsWith('audit-'));

assert.equal(isValidAccountId('712020:8f3a1b2c-1234'), true);
assert.equal(isValidAccountId('u1'), false); // too short to be real
assert.equal(isValidAccountId('x" OR assignee is not EMPTY'), false);
assert.equal(isValidAccountId(''), false);
assert.equal(isValidAccountId(null), false);

// mapPool: partial failures are reported in place, order preserved,
// and the concurrency limit is respected.
let inFlight = 0;
let maxInFlight = 0;
const results = await mapPool([1, 2, 3, 4, 5], 2, async (n) => {
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise((resolve) => setTimeout(resolve, 5));
  inFlight--;
  if (n === 3) throw new Error('boom');
  return n * 10;
});
assert.equal(maxInFlight, 2);
assert.deepEqual(
  results.map((r) => (r.ok ? r.value : r.error.message)),
  [10, 20, 'boom', 40, 50],
);
assert.deepEqual(await mapPool([], 4, async () => 1), []);

console.log('ghost.test.mjs: all tests passed');

// --- Deep pass: exposure, owned items, plan, checklist, trend, CSV ---
const {
  attachOwned, scoreGhost, projectImpact, buildChecklist,
  planTransfer, makeSnapshot, diffSnapshots, reportToCsv,
} = require('../src/lib/ghost.js');

const NOW = '2026-12-22T00:00:00.000Z';
const richIssue = (key, fields) => ({
  key,
  fields: {
    summary: key, status: { name: 'To Do' }, project: { key: 'OPS' },
    assignee: gary, ...fields,
  },
});
const byUser2 = groupIssuesByAssignee([
  richIssue('OPS-1', { priority: { name: 'Highest' }, duedate: '2026-12-01', updated: '2026-08-01T00:00:00.000Z' }),
  richIssue('OPS-2', { priority: { name: 'High' }, duedate: '2027-01-15', updated: '2026-12-20T00:00:00.000Z' }),
  richIssue('OPS-3', { priority: { name: 'Low' }, updated: '2026-12-21T00:00:00.000Z' }),
]);
attachLeads(byUser2, [
  { type: 'project', projectKey: 'OPS', name: 'Ops', leadAccountId: 'u1', leadName: 'Gone Gary', leadActive: false },
]);
attachOwned(byUser2, [
  { kind: 'filter', id: '10', name: 'Board feed', ownerAccountId: 'u1', ownerName: 'Gone Gary', ownerActive: false },
  { kind: 'dashboard', id: '20', name: 'Ops wall', ownerAccountId: 'u1', ownerName: 'Gone Gary', ownerActive: false },
  // Filter-only ghost: no issues, no leads, still reported.
  { kind: 'filter', id: '11', name: 'Orphan filter', ownerAccountId: 'u7', ownerName: 'Filter Fran', ownerActive: false },
]);
const report2 = buildReport(byUser2, NOW);
assert.equal(report2.length, 2);
assert.equal(report2[0].accountId, 'u1'); // highest exposure first
// 8 overdue + 9 priority (6+3) + 2 stale + 10 lead + 6 filter + 6 dashboard + 3 issues
assert.equal(report2[0].risk.score, 44);
assert.equal(report2[0].risk.band, 'High');
assert.ok(report2[0].risk.reasons.some((r) => r.includes('overdue')));
assert.equal(report2[1].filters.length, 1);
assert.deepEqual(summarise(report2), {
  ghosts: 2, orphanedIssues: 3, leadRoles: 1, filters: 2, dashboards: 1, critical: 0,
});

// Score caps and bands.
const capped = scoreGhost({
  issues: Array.from({ length: 50 }, () => ({
    priority: 'Highest', dueDate: '2020-01-01', updated: '2020-01-01T00:00:00.000Z',
  })),
  leadRoles: [1, 2, 3], filters: [1, 2, 3], dashboards: [1, 2, 3],
}, NOW);
assert.equal(capped.score, 100);
assert.equal(capped.band, 'Critical');
assert.equal(scoreGhost({ issues: [], leadRoles: [], filters: [], dashboards: [] }, NOW).band, 'Low');

const impact = projectImpact(report2);
assert.equal(impact[0].projectKey, 'OPS');
assert.equal(impact[0].orphanedIssues, 3);
assert.equal(impact[0].ghostLeads, 1);
assert.deepEqual(impact[0].people, ['Gone Gary']);

const checklist = buildChecklist(report2[0]);
assert.equal(checklist.length, 8);
assert.equal(checklist.filter((s) => s.mode === 'auto').length, 5);
assert.equal(checklist.filter((s) => s.mode === 'manual').length, 3);
assert.ok(checklist[3].detail.includes('1 found'));

const plan = planTransfer(report2);
assert.deepEqual(plan.totals, { people: 2, issues: 3, leadRoles: 1, filters: 2, dashboards: 1 });
assert.deepEqual(plan.rows[0].projects, ['OPS']);
assert.deepEqual(planTransfer([]).totals.people, 0);

const snapA = makeSnapshot(report2, '2026-12-15T00:00:00.000Z');
const snapB = makeSnapshot(report2.slice(1), '2026-12-22T00:00:00.000Z');
const diff = diffSnapshots(snapA, snapB);
assert.equal(diff.clearedGhosts, 1);
assert.equal(diff.newGhosts, 0);
assert.equal(diff.issuesDelta, -3);
assert.equal(diffSnapshots(null, snapB), null);

const csv = reportToCsv(report2);
assert.ok(csv.startsWith('person,account_id,status,exposure_score'));
assert.ok(csv.includes('Gone Gary,u1,deactivated,44,High,3'));
assert.ok(csv.includes('Board feed'));
assert.equal(reportToCsv([]).split('\n').length, 1);

const batchEntry = makeAuditEntry({
  batchId: 'batch-1', fromAccountId: 'u1', toAccountId: 'u9',
  filtersTransferred: 2, dashboardsFailed: 1, now: NOW,
});
assert.equal(batchEntry.batchId, 'batch-1');
assert.equal(batchEntry.filtersTransferred, 2);
assert.equal(batchEntry.dashboardsFailed, 1);

console.log('ghost.test.mjs: deep-pass tests passed');
