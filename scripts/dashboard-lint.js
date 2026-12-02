// Structural lint for a Grafana dashboard JSON: things that import fine but break silently.
export function lintDashboard(d) {
  const problems = [];
  if (!d.uid || !/^[a-zA-Z0-9_-]{1,40}$/.test(d.uid)) problems.push('dashboard needs a stable uid (links and provisioning depend on it)');
  if (!d.title) problems.push('dashboard needs a title');
  if (d.id != null) problems.push('"id" must be null: a fixed id collides with other dashboards on import');
  const panels = (d.panels || []).flatMap((p) => (p.type === 'row' && p.panels?.length ? [p, ...p.panels] : [p]));
  const ids = new Set();
  for (const p of panels) {
    const where = `panel ${p.id} "${p.title}"`;
    if (p.id == null || ids.has(p.id)) problems.push(`${where}: id missing or duplicated`);
    ids.add(p.id);
    if (p.type === 'row' || p.type === 'text') continue;
    if (!p.gridPos) problems.push(`${where}: no gridPos`);
    if (!p.targets?.length) problems.push(`${where}: no queries`);
    for (const t of p.targets || []) {
      if (!t.expr?.trim()) problems.push(`${where}: empty query ${t.refId}`);
      const ds = t.datasource || p.datasource;
      if (!ds || !String(ds.uid || '').startsWith('${')) problems.push(`${where}: datasource must be a dashboard variable, not a fixed uid`);
    }
  }
  if (!(d.templating?.list || []).some((v) => v.type === 'datasource')) problems.push('no datasource variable');
  return problems;
}

/** Every PromQL query of the dashboard, with the panel it belongs to (used by the live validation). */
export function dashboardQueries(d) {
  const panels = (d.panels || []).flatMap((p) => (p.type === 'row' && p.panels?.length ? p.panels : [p]));
  return panels.flatMap((p) => (p.targets || []).map((t) => ({ panel: p.title, refId: t.refId, expr: t.expr })));
}
