// Builds _site/index.html: the live ISO 42001 tasks page, grouped by person.
// Runs in GitHub Actions whenever an issue or milestone changes, and every morning.
//
// Model:  task = issue · due date = its milestone's due date · owner = "owner: <name>" label
//         done = issue closed (closed as "not planned" drops it from the page)
//
// Local test:  BOARD_FIXTURE=fixture.json [BOARD_NOW=2027-01-03] node scripts/build-site.mjs

import { mkdir, readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const config = JSON.parse(await readFile(new URL('board.config.json', root), 'utf8'));
const tz = config.timezone ?? 'Asia/Kolkata';
const tzLabel = config.timezoneLabel ?? 'IST';
const manager = config.manager ?? '';

// ---------- data ----------

async function gh(path) {
  const out = [];
  let url = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`;
  while (url) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}: ${await res.text()}`);
    out.push(...(await res.json()));
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '');
    url = next ? next[1] : null;
  }
  return out;
}

const data = process.env.BOARD_FIXTURE
  ? JSON.parse(await readFile(process.env.BOARD_FIXTURE, 'utf8'))
  : {
      milestones: await gh('milestones?state=all&per_page=100'),
      issues: await gh('issues?state=all&per_page=100'),
    };

// ---------- dates (YYYY-MM-DD strings) ----------

const now = process.env.BOARD_NOW ? new Date(process.env.BOARD_NOW) : new Date();
const ymd = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
const today = ymd(now);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const short = (d) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(d));
const stamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }).format(now);

// ---------- model ----------

const dueByMilestone = new Map(data.milestones.filter((m) => m.due_on).map((m) => [m.number, m.due_on.slice(0, 10)]));
const OWNER = /^owner:\s*/i;

// Issue body sections: "### What to do" (numbered list), "### Done when", "### Documents" (comma list).
function parseBody(body) {
  const sections = {};
  let current = null;
  for (const raw of (body ?? '').split(/\r?\n/)) {
    const h = /^#{2,4}\s+(.+)$/.exec(raw.trim());
    if (h) {
      current = h[1].trim().toLowerCase();
      sections[current] = [];
    } else if (current && !raw.trim().startsWith('<!--')) sections[current].push(raw.trim());
  }
  const lines = (name) => (sections[name] ?? []).filter(Boolean);
  return {
    steps: lines('what to do').map((l) => l.replace(/^(\d+[.)]|[-*])\s*/, '')).filter(Boolean),
    doneWhen: lines('done when').join(' '),
    docs: lines('documents')
      .join(',')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== 'AIMS-'),
  };
}

const tasks = data.issues
  .filter((i) => !i.pull_request)
  .filter((i) => !(i.state === 'closed' && i.state_reason === 'not_planned'))
  .map((i) => {
    const labels = i.labels.map((l) => (typeof l === 'string' ? l : l.name));
    let owners = labels.filter((l) => OWNER.test(l)).map((l) => l.replace(OWNER, '').trim());
    if (!owners.length) owners = (i.assignees ?? []).map((a) => a.login);
    if (!owners.length) owners = ['Unassigned'];
    const has = (re) => labels.some((l) => re.test(l));
    return {
      number: i.number,
      title: i.title,
      url: i.html_url,
      owners,
      due: i.milestone ? dueByMilestone.get(i.milestone.number) ?? null : null,
      done: i.state === 'closed',
      closedAt: i.closed_at,
      info: parseBody(i.body),
      tag: has(/^status:\s*blocked$/i) ? 'Blocked' : has(/^status:\s*in progress$/i) ? 'In progress' : null,
    };
  });

const doneCount = tasks.filter((t) => t.done).length;
const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);
const lateCount = tasks.filter((t) => !t.done && t.due && t.due < today).length;
const weekCount = tasks.filter((t) => !t.done && t.due && t.due >= today && daysBetween(today, t.due) <= 7).length;

const people = [...new Set(tasks.flatMap((t) => t.owners))].sort((a, b) =>
  a === 'Unassigned' ? 1 : b === 'Unassigned' ? -1 : a.localeCompare(b),
);

// ---------- html ----------

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function due(t) {
  if (!t.due) return { cls: '', text: 'No due date' };
  const d = daysBetween(today, t.due);
  if (d < 0) return { cls: 'late', text: `${-d} day${d === -1 ? '' : 's'} late (was due ${short(t.due)})` };
  if (d === 0) return { cls: 'soon', text: 'Due today' };
  if (d === 1) return { cls: 'soon', text: 'Due tomorrow' };
  if (d <= 3) return { cls: 'soon', text: `Due in ${d} days (${short(t.due)})` };
  return { cls: '', text: `Due ${short(t.due)}` };
}

const docConfig = config.documents ?? {};
const safeUrl = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : '');
function docChip(ref) {
  let label = ref;
  let url = '';
  if (/^all( documents)?$/i.test(ref)) {
    label = 'All documents';
    url = safeUrl(docConfig.folder);
  } else {
    const id = (/AIMS-\d{2}/i.exec(ref)?.[0] ?? '').toUpperCase();
    const d = docConfig[id];
    if (d) {
      label = `${id} ${d.name}`;
      url = safeUrl(d.url) || safeUrl(docConfig.folder); // no file link yet: open the folder
    }
  }
  return url
    ? `<a class="doc" href="${esc(url)}" target="_blank" rel="noopener">📄 ${esc(label)}</a>`
    : `<span class="doc">📄 ${esc(label)}</span>`;
}

function infoBlock(t) {
  const { steps, doneWhen, docs } = t.info;
  if (!steps.length && !doneWhen && !docs.length) return '';
  return `<div class="info">
    ${steps.length ? `<div class="info-label">What to do</div><ol class="steps">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
    ${doneWhen ? `<p class="done-when"><b>Done when:</b> ${esc(doneWhen)}</p>` : ''}
    ${docs.length ? `<div class="docs">${docs.map(docChip).join('')}</div>` : ''}
  </div>`;
}

function openRow(t, person) {
  const d = due(t);
  const tag = t.tag ? `<span class="tag${t.tag === 'Blocked' ? ' blocked' : ''}">${t.tag}</span>` : '';
  const with_ = t.owners.filter((o) => o !== person);
  const others = with_.length ? `<span>With ${esc(with_.join(', '))}</span>` : '';
  return `<li class="task ${d.cls}">
  <div class="task-row">
    <div class="task-text">
      <div class="task-title">${esc(t.title)}</div>
      <div class="task-meta"><span class="due">${esc(d.text)}</span>${tag}${others}</div>
    </div>
    <a class="btn" href="${esc(t.url)}" target="_blank" rel="noopener" title="Opens the task on GitHub. Add a note, then click Close issue.">I did this</a>
  </div>
  ${infoBlock(t)}
</li>`;
}

function doneRow(t) {
  const when = t.closedAt ? ` <span class="when">${short(ymd(new Date(t.closedAt)))}</span>` : '';
  return `<li class="done-item"><span class="tick" aria-hidden="true">✓</span><span class="done-title">${esc(t.title)}${when}</span><a class="btn-undo" href="${esc(t.url)}" target="_blank" rel="noopener" title="Opens the task on GitHub. Click Reopen issue.">Undo</a></li>`;
}

function personSection(name) {
  const mine = tasks.filter((t) => t.owners.includes(name));
  const open = mine
    .filter((t) => !t.done)
    .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.number - b.number);
  const done = mine.filter((t) => t.done).sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
  const p = pct(done.length, mine.length);
  return `<section class="person" data-person="${esc(name)}">
  <div class="person-head"><h2>${esc(name)}</h2><span class="count">${done.length} of ${mine.length} done</span></div>
  <div class="bar small" role="progressbar" aria-valuenow="${p}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(name)} progress"><span style="width:${p}%"></span></div>
  ${open.length ? `<ul class="tasks">${open.map((t) => openRow(t, name)).join('\n')}</ul>` : '<p class="empty">All done. 🎉</p>'}
  ${done.length ? `<details class="done"><summary>Done (${done.length})</summary><ul>${done.map(doneRow).join('\n')}</ul></details>` : ''}
</section>`;
}

const toGo = daysBetween(today, config.target.date);
const toGoText =
  toGo > 1 ? `in <b>${toGo} days</b>` : toGo === 1 ? '<b>tomorrow</b>' : toGo === 0 ? '<b>today</b>' : `<b>${-toGo} days ago</b>`;
const overall = pct(doneCount, tasks.length);

const chips = [
  `<button class="chip" data-person="all" aria-pressed="true">Everyone</button>`,
  ...people.map((name) => {
    const mine = tasks.filter((t) => t.owners.includes(name));
    return `<button class="chip" data-person="${esc(name)}" aria-pressed="false">${esc(name)}<span class="n">${mine.filter((t) => t.done).length}/${mine.length}</span></button>`;
  }),
].join('\n');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(config.siteTitle ?? 'ISO 42001 tasks')}</title>
<style>
:root{--bg:#f6f5f1;--card:#fff;--text:#1d1d1b;--muted:#6b6a64;--line:#e6e3dc;--track:#ebe9e3;--accent:#2f6f4f;--accent-soft:#e2efe7;--late:#b42318;--late-soft:#fdecea;--soon:#8a5a00;--soon-soft:#fff3d4}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--text:#ecebe6;--muted:#a3a29b;--line:#2f2e2b;--track:#2f2e2b;--accent:#62b88d;--accent-soft:#1e3a2b;--late:#ff8f85;--late-soft:#3b1f1c;--soon:#f0c35a;--soon-soft:#3a3018}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:28px 16px 56px}
h1{font-size:24px;line-height:1.2;margin:0}
.sub{color:var(--muted);margin:4px 0 20px;font-size:13px}
.summary{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:18px}
.summary-top{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.pct{font-size:40px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums}
.stats{display:flex;gap:6px 18px;flex-wrap:wrap;color:var(--muted);font-size:13.5px;margin-top:12px}
.stats b{color:var(--text)}
.stats .late b{color:var(--late)}
.bar{height:10px;background:var(--track);border-radius:99px;overflow:hidden;margin-top:14px}
.bar span{display:block;height:100%;background:var(--accent);border-radius:99px;min-width:4px}
.bar.small{height:6px;margin:8px 0 4px}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 18px}
.chip{border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:99px;padding:6px 12px;font:inherit;font-size:13.5px;cursor:pointer}
.chip[aria-pressed=true]{background:var(--text);color:var(--bg);border-color:var(--text)}
.chip .n{opacity:.65;margin-left:6px;font-variant-numeric:tabular-nums}
.person{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 20px;margin-bottom:14px}
.person-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.person h2{font-size:18px;margin:0}
.count{color:var(--muted);font-size:13px;white-space:nowrap}
ul{list-style:none;margin:0;padding:0}
.task{padding:14px 0;border-top:1px solid var(--line)}
.tasks .task:first-child{border-top:0}
.task-row{display:flex;align-items:center;justify-content:space-between;gap:14px}
.task-title{font-weight:600}
.info{margin-top:10px;padding:10px 12px;background:var(--bg);border-radius:10px;font-size:13.5px}
.info-label{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.steps{margin:4px 0 6px;padding-left:20px}
.steps li{margin:2px 0}
.done-when{margin:6px 0 0}
.docs{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.doc{border:1px solid var(--line);background:var(--card);border-radius:6px;padding:2px 8px;font-size:12.5px;color:var(--muted);text-decoration:none}
a.doc{color:var(--accent);border-color:var(--accent)}
a.doc:hover{text-decoration:underline}
.btn-undo{margin-left:auto;flex:none;font-size:12.5px;color:var(--muted);border:1px solid var(--line);border-radius:6px;padding:2px 10px;text-decoration:none}
.btn-undo:hover{color:var(--text);border-color:var(--text)}
.done-title{flex:1}
.task-meta{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:3px;font-size:12.5px;color:var(--muted)}
.late .due{color:var(--late);font-weight:600}
.soon .due{color:var(--soon);font-weight:600}
.tag{border-radius:6px;padding:0 7px;background:var(--accent-soft);color:var(--accent);font-weight:600}
.tag.blocked{background:var(--late-soft);color:var(--late)}
.btn{flex:none;border:1px solid var(--accent);color:var(--accent);border-radius:8px;padding:7px 14px;font-size:13.5px;font-weight:600;text-decoration:none;white-space:nowrap}
.btn:hover,.btn:focus-visible{background:var(--accent);color:var(--card)}
details.done{margin-top:8px;border-top:1px solid var(--line);padding-top:10px}
details.done summary{cursor:pointer;color:var(--muted);font-size:13px}
.done-item{display:flex;gap:8px;padding:5px 0;font-size:14px;color:var(--muted)}
.done-item .tick{color:var(--accent);font-weight:700}
.when{font-size:12px;margin-left:4px}
.empty{color:var(--muted);font-size:14px;margin:10px 0 0}
footer{color:var(--muted);font-size:13px;margin-top:26px;line-height:1.6}
footer ol{padding-left:18px;margin:6px 0 12px}
@media (max-width:540px){.task-row{flex-direction:column;align-items:stretch;gap:8px}.btn{text-align:center}.pct{font-size:34px}}
</style>
</head>
<body>
<div class="wrap">
<h1>${esc(config.siteTitle ?? 'ISO 42001 tasks')}</h1>
<p class="sub">${esc(config.siteSubtitle ?? '')}${manager ? ` Managed by <b>${esc(manager)}</b>.` : ''} Updated ${esc(stamp)} ${esc(tzLabel)}.</p>

<div class="summary">
  <div class="summary-top"><span class="pct">${overall}%</span><span><b>${doneCount} of ${tasks.length}</b> tasks done</span></div>
  <div class="bar" role="progressbar" aria-valuenow="${overall}" aria-valuemin="0" aria-valuemax="100" aria-label="Overall progress"><span style="width:${overall}%"></span></div>
  <div class="stats">
    <span>${esc(config.target.label)} ${toGoText} (${esc(config.target.when ?? short(config.target.date))})</span>
    <span class="${lateCount ? 'late' : ''}"><b>${lateCount}</b> late</span>
    <span><b>${weekCount}</b> due in the next 7 days</span>
  </div>
</div>

<nav class="chips" aria-label="Show tasks for">
${chips}
</nav>

<main>
${people.map(personSection).join('\n')}
</main>

<footer>
  <b>How to use this page</b>
  <ol>
    <li>Click your name at the top to see only your tasks. Bookmark it; it opens on your tasks next time.</li>
    <li>Read <b>What to do</b> under each task. Open the 📄 document if one is linked, and update it there.</li>
    <li>Finished? Click <b>I did this</b>. GitHub opens: sign in, write a short note or paste a link to the proof, then click <b>Close issue</b>.</li>
    <li>Made a mistake? Open <b>Done</b> under your name, click <b>Undo</b>, then click <b>Reopen issue</b> on GitHub.</li>
    <li>The page updates about a minute after any change.</li>
  </ol>
  To mark tasks done you need a GitHub account that ${manager ? esc(manager) : 'the manager'} has added to the project.${manager ? ` Questions or a new task? Ask <b>${esc(manager)}</b>.` : ''}
</footer>
</div>
<script>
(function () {
  var chips = Array.prototype.slice.call(document.querySelectorAll('.chip'));
  var sections = Array.prototype.slice.call(document.querySelectorAll('.person'));
  function show(name) {
    var valid = sections.some(function (s) { return s.dataset.person === name; });
    var pick = valid ? name : 'all';
    chips.forEach(function (c) { c.setAttribute('aria-pressed', String(c.dataset.person === pick)); });
    sections.forEach(function (s) { s.hidden = pick !== 'all' && s.dataset.person !== pick; });
    return pick;
  }
  function fromHash() { try { return decodeURIComponent(location.hash.slice(1)); } catch (e) { return ''; } }
  var saved = '';
  try { saved = localStorage.getItem('aims-person') || ''; } catch (e) {}
  show(fromHash() || saved);
  chips.forEach(function (c) {
    c.addEventListener('click', function () {
      var pick = show(c.dataset.person);
      try { localStorage.setItem('aims-person', pick === 'all' ? '' : pick); } catch (e) {}
      history.replaceState(null, '', pick === 'all' ? location.pathname : '#' + encodeURIComponent(pick));
    });
  });
  window.addEventListener('hashchange', function () { show(fromHash()); });
})();
</script>
</body>
</html>
`;

await mkdir(new URL('_site/', root), { recursive: true });
await writeFile(new URL('_site/index.html', root), html);
await writeFile(new URL('_site/.nojekyll', root), '');
console.log(`Site: ${doneCount}/${tasks.length} done, ${lateCount} late, ${people.length} people.`);
