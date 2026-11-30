import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { articleTitle } from './article-utils.mjs';

const root = process.cwd();
const notesDir = join(root, 'notes-content');
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const files = existsSync(notesDir)
  ? readdirSync(notesDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md')).map((entry) => entry.name)
  : [];
const notes = files.map((file) => {
  const markdown = readFileSync(join(notesDir, file), 'utf8');
  const date = (markdown.match(/^date:\s*(\d{4}-\d{2}-\d{2})$/m) || [])[1]
    || basename(file).match(/(?:^|[-_])(20\d{6})(?=\.md$)/)?.[1]?.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
    || '';
  const excerpt = (markdown.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#') && !line.startsWith('![') && !/^https?:\/\//i.test(line.trim())) || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_>#|]/g, '').trim();
  return { file, date, title: articleTitle(markdown, file), excerpt };
}).sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title, 'zh-CN'));

const rows = notes.length
  ? `<section class="container article-list notes-list">${notes.map((note, index) => `<a class="article-row" href="notes.html?note=${encodeURIComponent(note.file)}"><div class="article-index">${String(notes.length - index).padStart(2, '0')}</div><div class="article-content"><p class="article-kicker">NOTES · ${escapeHtml(note.date || '日期待补充')}</p><h2>${escapeHtml(note.title)}</h2><p>${escapeHtml(note.excerpt)}</p></div><span class="arrow">↗</span></a>`).join('\n')}</section>`
  : '<section class="container empty-notes"><div class="empty-mark">✳</div><h2>随笔正在积攒中</h2><p>这里会放下生活、阅读和工作之间那些松散的连接。</p><a class="text-link" href="index.html">回到首页 <span>↗</span></a></section>';

const notesPage = join(root, 'notes.html');
let html = readFileSync(notesPage, 'utf8');
const placeholder = /<section class="container (?:empty-notes|article-list notes-list)">[\s\S]*?<\/section>/;
if (!placeholder.test(html)) throw new Error('notes.html 中找不到随笔列表占位区域');
html = html.replace(placeholder, rows);
writeFileSync(notesPage, html, 'utf8');
console.log(`已生成随笔列表：${notes.length} 篇。`);
