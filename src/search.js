import { callTimeoutMs, grafana } from './grafana.js';

const PAGE_SIZE = 100;
const ROOT = 'general';

async function search(filters, page, limit, deadline) {
  const hits = await grafana('/api/search', { ...filters, page, limit }, deadline);
  if (!Array.isArray(hits) || hits.some(h => !h?.uid || typeof h.title !== 'string' || !['dash-folder', 'dash-db'].includes(h.type))) {
    throw new Error('Unsupported Grafana search response.');
  }
  return hits;
}

async function searchPage(filters, page, deadline) {
  const hits = await search(filters, page, PAGE_SIZE, deadline);
  // Grafana uses (page - 1) * limit as the offset. Probe just the next item on full pages.
  const more = hits.length === PAGE_SIZE && (await search(filters, page * PAGE_SIZE + 1, 1, deadline)).length > 0;
  return { hits, page, more };
}

const title = text => text.replace(/[\r\n]+/g, ' ') || '(untitled)';
const entry = hit => `${hit.uid} | ${title(hit.title)}`;
const folderHeading = (uid, name) => uid ? `${title(name || uid)} (folder=${uid})` : 'Root';
const count = (items, noun) => `${items.length} ${noun}${items.length === 1 ? '' : 's'}`;

function listing(heading, { hits, page, more }, groupByFolder = false) {
  const folders = hits.filter(h => h.type === 'dash-folder');
  const dashboards = hits.filter(h => h.type === 'dash-db');
  const lines = [`${heading}  ·  page ${page}  ·  ${count(folders, 'folder')}  ·  ${count(dashboards, 'dashboard')}`];
  function section(label, rows) {
    if (!rows.length) return;
    lines.push('', label);
    if (!groupByFolder) return lines.push(...rows.map(entry));
    for (const [uid, items] of Map.groupBy(rows, h => h.folderUid)) {
      lines.push('', folderHeading(uid, items[0].folderTitle), ...items.map(entry));
    }
  }
  section('Folders (folder=UID)', folders);
  section('Dashboards (uid=UID)', dashboards);
  if (more) lines.push('', `More results. Repeat with page=${page + 1}.`);
  return lines.join('\n');
}

async function resolveFolder(folder, page, deadline) {
  // Grafana search indexes folders by dashboardUIDs too. A title can contain literal slashes.
  if (/^[\w-]+$/.test(folder)) {
    const [hit] = await search({ type: 'dash-folder', dashboardUIDs: folder }, 1, 1, deadline);
    if (hit?.uid === folder) return { parent: hit };
  }
  const filters = { type: 'dash-folder', query: folder };
  const first = await searchPage(filters, 1, deadline);
  if (!first.hits.length) throw new Error(`No accessible folder matching "${folder}".`);
  if (!first.more) {
    if (first.hits.length === 1) return { parent: first.hits[0] };
    const exact = first.hits.filter(h => h.title.toLowerCase() === folder.toLowerCase());
    if (exact.length === 1) return { parent: exact[0] };
  }
  return { candidates: page === 1 ? first : await searchPage(filters, page, deadline) };
}

export async function searchDashboards({ query, tag, folder, page = 1 }) {
  const deadline = Date.now() + callTimeoutMs();
  const { parent, candidates } = folder ? await resolveFolder(folder, page, deadline) : {};
  if (candidates) return listing('Several folders match. Choose a folder UID', candidates, true);
  const globalSearch = !parent && Boolean(query || tag);
  const filters = {};
  if (!globalSearch) filters.folderUIDs = parent?.uid ?? ROOT;
  if (query) filters.query = query;
  if (tag) Object.assign(filters, { tag, type: 'dash-db' });
  const result = await searchPage(filters, page, deadline);
  // Never silently show unrelated dashboards if a server ignores the folder filter.
  if (!globalSearch && result.hits.some(h => (h.folderUid || ROOT) !== filters.folderUIDs)) {
    throw new Error('Grafana returned results outside the requested folder.');
  }
  return listing(globalSearch ? 'Search' : folderHeading(parent?.uid, parent?.title), result, globalSearch);
}
