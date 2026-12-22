import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, Checkbox, CodeBlock, DynamicTable, Heading, Inline, Label,
  Lozenge, ProgressBar, SectionMessage, Spinner, Stack, Text, Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';

// UI Kit fields hand back either a value or a DOM-like event
// depending on version; accept both.
const valueFromChange = (e) => (typeof e === 'string' ? e : e?.target?.value ?? '');
const checkedFromChange = (e) =>
  typeof e === 'boolean' ? e : Boolean(e?.target?.checked);

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const formatDate = (iso) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
};

const BAND_APPEARANCE = {
  Critical: 'removed',
  High: 'moved',
  Medium: 'inprogress',
  Low: 'default',
};

// CSV is built here from the report already on screen, so what the
// admin copies into a ticket matches what they are looking at.
const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const reportToCsv = (report) => {
  const lines = [[
    'person', 'account_id', 'status', 'exposure_score', 'exposure_band',
    'open_issues', 'projects', 'lead_roles', 'filters', 'dashboards', 'risk_reasons',
  ].join(',')];
  for (const user of report) {
    lines.push([
      user.displayName, user.accountId,
      user.active ? 'active' : 'deactivated',
      user.risk?.score ?? '', user.risk?.band ?? '',
      user.openIssues,
      Object.entries(user.byProject || {}).map(([k, v]) => `${k}:${v}`).join(' '),
      (user.leadRoles || []).map((r) => `${r.type} lead ${r.name} (${r.projectKey})`).join('; '),
      (user.filters || []).map((f) => f.name).join('; '),
      (user.dashboards || []).map((d) => d.name).join('; '),
      (user.risk?.reasons || []).join('; '),
    ].map(csvCell).join(','));
  }
  return lines.join('\n');
};

const App = () => {
  const [report, setReport] = useState([]);
  const [totals, setTotals] = useState(null);
  const [projects, setProjects] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [audit, setAudit] = useState([]);
  const [history, setHistory] = useState([]);
  const [trend, setTrend] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [manualId, setManualId] = useState('');
  const [selected, setSelected] = useState({}); // accountId -> true
  const [userQuery, setUserQuery] = useState('');
  const [userResults, setUserResults] = useState(null);
  const [successor, setSuccessor] = useState(null);
  const [preview, setPreview] = useState(null);
  const [showCsv, setShowCsv] = useState(false);

  const applyScan = (result) => {
    if (!result || !result.report) return;
    setReport(result.report);
    setTotals(result.totals || null);
    setProjects(result.projects || []);
    setWarnings(result.warnings || []);
    if (result.history) setHistory(result.history);
    if ('trend' in result) setTrend(result.trend);
    // Keep selections that still exist after a rescan.
    setSelected((current) => {
      const alive = {};
      for (const user of result.report) {
        if (current[user.accountId]) alive[user.accountId] = true;
      }
      return alive;
    });
  };

  const run = async (label, call) => {
    setBusy(true);
    setBusyLabel(label);
    setError(null);
    try {
      return await call();
    } catch (e) {
      setError(String(e?.message || e));
      return null;
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  useEffect(() => {
    (async () => {
      try {
        applyScan(await invoke('scanGhosts', {}));
        const stored = await invoke('getAudit');
        setAudit(stored.audit || []);
        setHistory(stored.history || []);
        setTrend(stored.trend || null);
      } catch (e) {
        setError(String(e?.message || e));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const selectedGhosts = report.filter((user) => selected[user.accountId]);

  const toggleSelected = (accountId, checked) => {
    setSelected((current) => ({ ...current, [accountId]: checked }));
    setPreview(null);
  };

  const onSeedDemo = async () => {
    const result = await run('Creating demo issues…', () => invoke('seedDemo'));
    if (!result) return;
    setManualId(result.yourAccountId);
    const unassigned = (result.assignFailures || []).length;
    setNotice(
      `Created ${result.created.join(', ')} in ${result.projectKey}` +
      (unassigned
        ? `, but ${plural(unassigned, 'issue')} could not be assigned to you ` +
          `(${result.assignFailures.map((f) => `${f.key}: ${f.reason}`).join('; ')}), ` +
          'so a self-scan will not find those'
        : ', assigned to you') +
      (result.failed ? ` (${result.failed} could not be created)` : '') +
      `. Your accountId is filled in below — scan yourself, select your row, ` +
      'pick yourself as successor to see the dry-run preview, or a teammate to execute.');
  };

  const mappings = () => selectedGhosts.map((ghost) => ({
    fromAccountId: ghost.accountId,
    fromName: ghost.displayName,
  }));

  const onPreview = async () => {
    const result = await run('Building preview…', () => invoke('previewTransfer', {
      mappings: mappings(),
      toAccountId: successor.accountId,
      toName: successor.displayName,
    }));
    if (result) setPreview(result);
  };

  const onTransfer = async () => {
    const result = await run(
      `Transferring ${plural(selectedGhosts.length, 'person')} to ${successor.displayName}…`,
      () => invoke('transferBatch', {
        mappings: mappings(),
        toAccountId: successor.accountId,
        toName: successor.displayName,
      }));
    if (!result) return;
    applyScan(result);
    setAudit(result.audit || []);
    const moved = result.entries.reduce((sum, entry) => ({
      issues: sum.issues + entry.issuesTransferred,
      roles: sum.roles + entry.leadRolesTransferred,
      filters: sum.filters + entry.filtersTransferred,
      dashboards: sum.dashboards + entry.dashboardsTransferred,
      failed: sum.failed + entry.issuesFailed + entry.leadRolesFailed +
        entry.filtersFailed + entry.dashboardsFailed,
    }), { issues: 0, roles: 0, filters: 0, dashboards: 0, failed: 0 });
    setNotice(
      `Moved ${plural(moved.issues, 'issue')}, ${plural(moved.roles, 'lead role')}, ` +
      `${plural(moved.filters, 'filter')} and ${plural(moved.dashboards, 'dashboard')} ` +
      `to ${successor.displayName}.` +
      (moved.failed ? ` ${plural(moved.failed, 'item')} could not be moved — reasons are in the audit log.` : '') +
      (result.auditSaved ? '' : ' The audit log could not be saved this time.'));
    setSelected({});
    setSuccessor(null);
    setPreview(null);
  };

  const ghostRows = report.map((user) => ({
    key: user.accountId,
    cells: [
      { key: 'select', content: (
        <Checkbox
          label={`Select ${user.displayName}`}
          isChecked={Boolean(selected[user.accountId])}
          isDisabled={busy}
          onChange={(e) => toggleSelected(user.accountId, checkedFromChange(e))}
        />) },
      { key: 'person', content: (
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={user.active ? 'default' : 'removed'}>
              {user.active ? 'ACTIVE' : 'DEACTIVATED'}
            </Lozenge>
            <Text>{user.displayName}</Text>
          </Inline>
          <Text>{(user.risk?.reasons || []).join(' · ')}</Text>
        </Stack>) },
      { key: 'risk', content: (
        <Lozenge appearance={BAND_APPEARANCE[user.risk?.band] || 'default'}>
          {user.risk ? `${user.risk.band} ${user.risk.score}` : '—'}
        </Lozenge>) },
      { key: 'issues', content: String(user.openIssues) },
      { key: 'leads', content: String(user.leadRoles.length) },
      { key: 'filters', content: String((user.filters || []).length) },
      { key: 'dashboards', content: String((user.dashboards || []).length) },
      { key: 'projects', content:
        Object.entries(user.byProject || {}).map(([k, v]) => `${k}: ${v}`).join(', ') || '—' },
    ],
  }));

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Heading size="large">GhostWork</Heading>
        <Text>
          Deactivating a leaver's account moves nothing: open issues, lead
          roles, saved filters and dashboards stay owned by a dead account.
          GhostWork lists that orphaned work per person, ranked by exposure,
          and transfers it to a successor — previewed first, recorded after.
        </Text>
      </Stack>

      {error && (
        <SectionMessage appearance="error" title="Something went wrong">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {notice && (
        <SectionMessage appearance="success">
          <Text>{notice}</Text>
        </SectionMessage>
      )}
      {warnings.map((warning) => (
        <SectionMessage key={warning} appearance="warning">
          <Text>{warning}</Text>
        </SectionMessage>
      ))}
      {loading && (
        <Inline space="space.100" alignBlock="center">
          <Spinner />
          <Text>Scanning deactivated users for orphaned work…</Text>
        </Inline>
      )}
      {busy && !loading && (
        <Stack space="space.050">
          <Text>{busyLabel}</Text>
          <ProgressBar value={0.5} />
        </Stack>
      )}

      {totals && !loading && (
        <Inline space="space.100">
          <Lozenge appearance={totals.ghosts ? 'removed' : 'success'}>
            {plural(totals.ghosts, 'person')} with orphaned work
          </Lozenge>
          {totals.critical > 0 && (
            <Lozenge appearance="removed">{plural(totals.critical, 'critical exposure')}</Lozenge>
          )}
          <Lozenge appearance="moved">{plural(totals.orphanedIssues, 'orphaned issue')}</Lozenge>
          <Lozenge appearance="default">{plural(totals.leadRoles, 'lead role')}</Lozenge>
          <Lozenge appearance="default">{plural(totals.filters || 0, 'filter')}</Lozenge>
          <Lozenge appearance="default">{plural(totals.dashboards || 0, 'dashboard')}</Lozenge>
        </Inline>
      )}
      {trend && (
        <Text>
          Since the previous scan ({formatDate(trend.since)}): orphaned issues{' '}
          {trend.issuesDelta > 0 ? `up ${trend.issuesDelta}` : trend.issuesDelta < 0
            ? `down ${-trend.issuesDelta}` : 'unchanged'}
          {trend.newGhosts ? `, ${plural(trend.newGhosts, 'new person')} appeared` : ''}
          {trend.clearedGhosts ? `, ${plural(trend.clearedGhosts, 'person')} cleared` : ''}.
        </Text>
      )}
      {history.length > 1 && (
        <Text>
          Scan history (orphaned issues):{' '}
          {[...history].reverse().map((entry) => entry.totals.orphanedIssues).join(' → ')}
        </Text>
      )}

      <Inline space="space.100">
        <Button
          appearance="primary"
          isDisabled={busy || loading}
          onClick={async () => {
            setPreview(null);
            applyScan(await run('Rescanning…', () => invoke('scanGhosts', {})));
          }}
        >
          Rescan deactivated users
        </Button>
        <Button isDisabled={busy || loading} onClick={onSeedDemo}>
          Create demo data
        </Button>
        <Button
          isDisabled={busy || loading || report.length === 0}
          onClick={() => setShowCsv((value) => !value)}
        >
          {showCsv ? 'Hide CSV report' : 'CSV report'}
        </Button>
      </Inline>
      {showCsv && report.length > 0 && (
        <Stack space="space.050">
          <Text>Copy into a ticket or spreadsheet. Exposure reasons are included so the score stays auditable.</Text>
          <CodeBlock language="text" text={reportToCsv(report)} />
        </Stack>
      )}

      <Stack space="space.100">
        <Label labelFor="gw-manual">
          Scan one person by accountId (works for active users too)
        </Label>
        <Inline space="space.100">
          <Textfield
            id="gw-manual"
            value={manualId}
            placeholder="e.g. 712020:8f3a1b2c-…"
            onChange={(e) => setManualId(valueFromChange(e))}
          />
          <Button
            isDisabled={busy || loading || !manualId.trim()}
            onClick={async () => {
              setPreview(null);
              applyScan(await run('Scanning…',
                () => invoke('scanGhosts', { accountId: manualId.trim() })));
            }}
          >
            Scan this person
          </Button>
        </Inline>
      </Stack>

      {!loading && report.length === 0 && (
        <SectionMessage appearance="information" title="No orphaned work found">
          <Text>
            No deactivated user owns open issues, lead roles, filters or
            dashboards on this site. That is the healthy state. To see the
            transfer flow anyway: create the demo data, scan your own
            accountId, select your row, and pick yourself as successor to
            see the dry-run preview — or a teammate to execute it.
          </Text>
        </SectionMessage>
      )}

      {report.length > 0 && (
        <Stack space="space.100">
          <Heading size="medium">Orphaned work by person</Heading>
          <Text>
            Exposure is a points table, not a model: overdue and
            high-priority issues, work untouched for 90+ days, lead roles,
            filters and dashboards. Reasons are listed under each name.
            Select people, then choose one successor for the batch.
          </Text>
          <DynamicTable
            label="Orphaned work by person"
            head={{ cells: [
              { key: 'select', content: 'Select' },
              { key: 'person', content: 'Person' },
              { key: 'risk', content: 'Exposure' },
              { key: 'issues', content: 'Issues' },
              { key: 'leads', content: 'Leads' },
              { key: 'filters', content: 'Filters' },
              { key: 'dashboards', content: 'Dashboards' },
              { key: 'projects', content: 'Projects' },
            ] }}
            rows={ghostRows}
            rowsPerPage={10}
          />
        </Stack>
      )}

      {projects.length > 0 && (
        <Stack space="space.100">
          <Heading size="medium">Projects carrying the damage</Heading>
          <DynamicTable
            label="Projects carrying orphaned work"
            head={{ cells: [
              { key: 'project', content: 'Project' },
              { key: 'issues', content: 'Orphaned issues' },
              { key: 'leads', content: 'Ghost leads' },
              { key: 'people', content: 'People' },
            ] }}
            rows={projects.map((project) => ({
              key: project.projectKey,
              cells: [
                { key: 'project', content: project.projectKey },
                { key: 'issues', content: String(project.orphanedIssues) },
                { key: 'leads', content: String(project.ghostLeads) },
                { key: 'people', content: project.people.join(', ') },
              ],
            }))}
            rowsPerPage={10}
          />
        </Stack>
      )}

      {selectedGhosts.length > 0 && (
        <Stack space="space.200">
          <Heading size="medium">
            Transfer {plural(selectedGhosts.length, 'person')} to a successor
          </Heading>
          <Stack space="space.100">
            <Label labelFor="gw-successor">Successor (search by name or email)</Label>
            <Inline space="space.100">
              <Textfield
                id="gw-successor"
                value={userQuery}
                placeholder="e.g. Sara"
                onChange={(e) => setUserQuery(valueFromChange(e))}
              />
              <Button
                isDisabled={busy || userQuery.trim().length < 2}
                onClick={async () => {
                  const results = await run('Searching users…',
                    () => invoke('searchUsers', { query: userQuery }));
                  if (results) setUserResults(results);
                }}
              >
                Search
              </Button>
            </Inline>
          </Stack>

          {userResults !== null && userResults.length === 0 && (
            <Text>No users match "{userQuery.trim()}".</Text>
          )}
          {(userResults || []).map((user) => {
            const isSelectedGhost = Boolean(selected[user.accountId]);
            // Same person may be picked to open the dry-run preview
            // (the only option on a single-user site); execution is
            // blocked in the preview. Deactivated stays unusable.
            const unusable = !user.active;
            return (
              <Button
                key={user.accountId}
                appearance={successor?.accountId === user.accountId ? 'primary' : 'default'}
                isDisabled={busy || unusable}
                onClick={() => { setSuccessor(user); setPreview(null); }}
              >
                {user.displayName}
                {isSelectedGhost ? ' (same person — preview only)'
                  : user.active ? '' : ' (deactivated)'}
              </Button>
            );
          })}

          {successor && !preview && (
            <Button appearance="primary" isDisabled={busy} onClick={onPreview}>
              Preview transfer to {successor.displayName}
            </Button>
          )}

          {successor && preview && (
            <SectionMessage appearance="warning" title="Dry-run preview — nothing moved yet">
              <Stack space="space.100">
                <Text>
                  This will move {plural(preview.plan.totals.issues, 'open issue')},{' '}
                  {plural(preview.plan.totals.leadRoles, 'lead role')},{' '}
                  {plural(preview.plan.totals.filters, 'filter')} and{' '}
                  {plural(preview.plan.totals.dashboards, 'dashboard')} from{' '}
                  {plural(preview.plan.totals.people, 'person')} to {successor.displayName}.
                  Counts were re-scanned just now; the transfer re-checks again,
                  so re-running is safe.
                </Text>
                {preview.plan.rows.map((row) => (
                  <Text key={row.accountId}>
                    {row.displayName}: {plural(row.issues, 'issue')},{' '}
                    {plural(row.leadRoles, 'lead role')}, {plural(row.filters, 'filter')},{' '}
                    {plural(row.dashboards, 'dashboard')}
                    {row.projects.length ? ` (${row.projects.join(', ')})` : ''}
                  </Text>
                ))}
                {(preview.permissionWarnings || []).map((warning) => (
                  <Text key={warning}>{warning}</Text>
                ))}
                {preview.checklists.map((checklist) => (
                  <Stack key={checklist.accountId} space="space.050">
                    <Text>Offboarding checklist — {checklist.displayName}</Text>
                    {checklist.steps.map((step) => (
                      <Text key={step.label}>
                        {step.mode === 'auto' ? 'GhostWork' : 'Manual'}: {step.label} — {step.detail}
                      </Text>
                    ))}
                  </Stack>
                ))}
                <Text>
                  There is no undo button. Reversing a transfer means running
                  it back the other way, which the audit log makes possible to
                  reconstruct.
                </Text>
                {(preview.previewOnly || selected[successor.accountId]) && (
                  <SectionMessage appearance="information">
                    <Text>
                      {preview.previewOnlyMessage ||
                        'Successor is the same person — preview only. Add a teammate to execute.'}
                    </Text>
                  </SectionMessage>
                )}
                <Inline space="space.100">
                  <Button
                    appearance="primary"
                    isDisabled={busy || preview.previewOnly || Boolean(selected[successor.accountId])}
                    onClick={onTransfer}
                  >
                    {busy ? 'Transferring…' : 'Transfer everything'}
                  </Button>
                  <Button isDisabled={busy} onClick={() => setPreview(null)}>
                    Back
                  </Button>
                </Inline>
              </Stack>
            </SectionMessage>
          )}
        </Stack>
      )}

      {audit.length > 0 && (
        <Stack space="space.100">
          <Heading size="medium">Audit log</Heading>
          {audit.map((entry) => {
            const failed = entry.issuesFailed + entry.leadRolesFailed +
              (entry.filtersFailed || 0) + (entry.dashboardsFailed || 0);
            return (
              <Stack key={entry.id} space="space.050">
                <Text>
                  {formatDate(entry.at)} — {entry.actor} moved{' '}
                  {plural(entry.issuesTransferred, 'issue')},{' '}
                  {plural(entry.leadRolesTransferred, 'lead role')},{' '}
                  {plural(entry.filtersTransferred || 0, 'filter')} and{' '}
                  {plural(entry.dashboardsTransferred || 0, 'dashboard')} from{' '}
                  {entry.fromName} to {entry.toName}
                  {failed ? ` (${plural(failed, 'failure')})` : ''}
                  {entry.issuesRemaining
                    ? ` — ${plural(entry.issuesRemaining, 'open issue')} still with ${entry.fromName}`
                    : ''}
                </Text>
                {(entry.failures || []).map((failure) => (
                  <Text key={failure.target}>
                    Could not move {failure.target}: {failure.reason}
                  </Text>
                ))}
              </Stack>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
