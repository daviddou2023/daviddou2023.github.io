import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { articleDate, articlePage, articleTitle } from './article-utils.mjs';
const root = process.cwd();
const sources = [
  { directory: 'content', type: 'article', page: articlePage },
  { directory: 'notes-content', type: 'note', page: (file) => `notes.html?note=${encodeURIComponent(file)}` }
];
const years = {};
const normalizeContent = (source) => source
  .replace(/!\[[^\]]*\]\([^)]+\)/g, '[image]')
  .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
  .split(/\r?\n/)
  .map((line) => line.trim().replace(/\s+/g, ' '))
  .filter(Boolean)
  .join('\n');
const gitVersions = (path) => {
  try {
    const history = execFileSync('git', ['log', '--reverse', '--follow', '--format=%H%x09%ad', '--date=format:%Y-%m-%d', '--', path], { encoding: 'utf8' }).trim();
    if (!history) return [];
    const versions = [];
    for (const line of history.split(/\r?\n/)) {
      const [hash, date] = line.split('\t');
      try {
        const source = execFileSync('git', ['show', `${hash}:${path.replaceAll('\\', '/')}`], { encoding: 'utf8' });
        const content = normalizeContent(source);
        if (!versions.length || versions.at(-1).content !== content) versions.push({ date, content });
      } catch { /* The path may have changed during a rename. */ }
    }
    return versions.map(({ date }) => date);
  } catch { return []; }
};
const latestCommitAt = (path) => {
  try {
    return execFileSync('git', ['log', '-1', '--format=%cI', '--follow', '--', path], { encoding: 'utf8' }).trim();
  } catch { return ''; }
};
const isDirty = (path) => { for (const args of [['diff', '--quiet', '--'], ['diff', '--cached', '--quiet', '--']]) { try { execFileSync('git', [...args, path]); } catch (error) { if (error.status === 1) return true; } } return false; };
const hasSemanticWorkingChange = (path, source) => {
  try {
    const committed = execFileSync('git', ['show', `HEAD:${path.replaceAll('\\', '/')}`], { encoding: 'utf8' });
    return normalizeContent(source) !== normalizeContent(committed);
  } catch { return false; }
};
const localDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
for (const { directory, type, page } of sources) {
  const contentDir = join(root, directory);
  const files = existsSync(contentDir) ? readdirSync(contentDir).filter((file) => file.toLowerCase().endsWith('.md')) : [];
  for (const file of files) {
    const path = join(directory, file);
    const fullPath = join(root, path);
    const source = readFileSync(fullPath, 'utf8');
    const title = articleTitle(source, file);
    const excerpt = (source.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#') && !line.startsWith('![') && !/^https?:\/\//i.test(line.trim())) || '').trim();
    const frontmatterDate = (source.match(/^date:\s*(\d{4}-\d{2}-\d{2})$/m) || [])[1];
    const stat = statSync(fullPath);
    const dates = new Set(gitVersions(path));
    if (isDirty(path) && hasSemanticWorkingChange(path, source)) dates.add(localDate(stat.mtime));
    const filenameDate = type === 'note' ? (basename(file).match(/(?:^|[-_])(20\d{6})(?=\.md$)/)?.[1] || '').replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') : articleDate(file);
    const fallbackDate = filenameDate || localDate(stat.mtime);
    const contributionDates = frontmatterDate ? [frontmatterDate] : (dates.size ? [...dates] : [fallbackDate]);
    const url = page(file);
    const submittedAt = latestCommitAt(path);
    for (const date of contributionDates) {
      const year = date.slice(0, 4);
      years[year] ||= { days: {}, entries: [] };
      years[year].days[date] = (years[year].days[date] || 0) + 1;
      years[year].entries.push({ date, submittedAt, title, excerpt, url, type });
    }
  }
}
for (const value of Object.values(years)) value.entries.sort((a, b) => b.date.localeCompare(a.date) || b.submittedAt.localeCompare(a.submittedAt)); mkdirSync(join(root, 'data'), { recursive: true }); writeFileSync(join(root, 'data', 'contributions.json'), JSON.stringify({ generatedAt: new Date().toISOString(), years }, null, 2));
