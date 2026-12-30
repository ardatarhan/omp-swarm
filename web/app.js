'use strict';

const $ = id => document.getElementById(id);
const tabs = document.querySelectorAll('[data-tab]');
let language;
let states;
let clock;
let current;
let latest;
let paused = false;
let connected = false;
let edges = [];
let frames = [];
let selectedImage;
const colors = new Map();

const t = (tr, en) => language === 'en' ? en : tr;

function setLanguage(next) {
  if (language === next) return;
  language = next;
  document.documentElement.lang = language;
  clock = new Intl.DateTimeFormat(t('tr-TR', 'en-US'), { hour: '2-digit', minute: '2-digit' });
  states = {
    working: t('Çalışıyor', 'Working'), waiting: t('Bekliyor', 'Waiting'),
    paused: t('Duraklatıldı', 'Paused'), killed: t('Çıkarıldı', 'Removed'),
    active: t('Çalışıyor', 'Active'), queued: t('Sırada', 'Queued'),
    blocked: t('Engel', 'Blocked'), review: t('İncelemede', 'In review'),
    done: t('Tamamlandı', 'Completed'), failed: t('Başarısız', 'Failed'),
  };
  $('access').textContent = t('Salt okunur', 'Read-only');
  $('mission').ariaLabel = t('Hedef', 'Goal');
  $('topics').ariaLabel = t('Görevler', 'Tasks');
  $('alerts').ariaLabel = t('Engeller ve incelemeler', 'Blockers and reviews');
  $('activity').ariaLabel = t('Ortak pano', 'Shared board');
  $('views').ariaLabel = t('Pano görünümleri', 'Board views');
  $('tab-feed').textContent = t('Akış', 'Feed');
  $('tab-team').textContent = t('Ekip', 'Team');
  $('tab-media').textContent = t('Görüntüler', 'Screenshots');
  $('search').placeholder = t('Mesaj ara, @üye, #no…', 'Search messages, @member, #id…');
  $('search').ariaLabel = t('Mesaj ara', 'Search messages');
  $('filter').ariaLabel = t('Üyeye göre filtrele', 'Filter by member');
  $('posts').ariaLabel = t('Ortak mesajlar', 'Shared messages');
  $('graph-title').textContent = t('İletişim ağı', 'Communication network');
  $('graph-hint').textContent = t('Bir üyeyi seçerek akışı filtrele.', 'Select a member to filter the feed.');
  $('reset').textContent = t('Tümü', 'All');
  $('links-title').textContent = t('Bağlantılar', 'Connections');
  $('lightbox').ariaLabel = t('Ekran görüntüsü', 'Screenshot');
  $('prev').ariaLabel = t('Önceki görüntü', 'Previous screenshot');
  $('next').ariaLabel = t('Sonraki görüntü', 'Next screenshot');
  $('close').textContent = t('Kapat', 'Close');
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function memberButton(name, className, text) {
  const button = el('button', className, text);
  button.dataset.member = name;
  button.setAttribute('aria-pressed', String($('filter').value === name));
  return button;
}

function avatar(name, className = 'circle') {
  const node = el('span', `${className} ${colors.get(name)}`, name.slice(0, 2).toUpperCase());
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function showTab(id) {
  for (const button of tabs) {
    const selected = button.dataset.tab === id;
    button.setAttribute('aria-pressed', String(selected));
    $(button.dataset.tab).hidden = !selected;
  }
}

function renderMission({ goal, running_summary, narrated, workstreams, threads, attention }) {
  $('title').textContent = goal.title || 'Swarm';
  $('goal').textContent = goal.line;
  $('goal').hidden = !goal.line || goal.title === goal.line;
  $('progress').textContent = `${workstreams.filter(w => w.state === 'done').length}/${workstreams.length}`;
  $('tasks').textContent = t('görev', workstreams.length === 1 ? 'task' : 'tasks');
  $('summary').textContent = running_summary;
  $('summary').hidden = !narrated;
  $('topics').replaceChildren(...workstreams.map(task => {
    const owner = task.owners[0];
    const button = memberButton(owner, `topic ${task.state}`);
    if (threads.length > 1) {
      const thread = threads.find(t => t.workstreams.includes(task.id));
      if (thread) button.append(el('small', null, thread.title));
    }
    const meta = el('span', 'meta');
    meta.append(el('span', `name ${colors.get(owner)}`, owner), el('span', null, states[task.state]));
    button.append(el('b', null, task.title), meta);
    return button;
  }));
  $('alerts').replaceChildren(...attention.map(item => {
    const owner = item.refs.find(ref => ref.member)?.member;
    const seq = item.refs.find(ref => ref.seq)?.seq;
    const label = item.kind === 'review' ? t('İnceleme', 'Review') : item.kind === 'failure' ? t('Hata', 'Error')
      : item.severity === 'high' ? states.blocked : t('Güncelleme yok', 'No updates');
    const row = el('div', 'alert');
    row.append(el('b', null, label), el('span', null, `@${owner} · ${item.why}`));
    const visible = seq && current.posts.some(p => p.id === seq);
    if (visible || owner) {
      const jump = el('button', null, visible ? `#${seq} · ${t('Mesaja git', 'Go to message')} ↗` : t('Akışı aç ↗', 'Open feed ↗'));
      jump.onclick = () => {
        $('filter').value = visible ? '' : owner;
        $('search').value = visible ? `#${seq}` : '';
        showTab('feed');
        renderFeed();
        $('posts').scrollTop = 0;
        $('posts').focus();
      };
      row.append(jump);
    }
    return row;
  }));
}

function renderTeam(members) {
  const filter = $('filter');
  const previous = filter.value;
  filter.replaceChildren(new Option(t('Tüm üyeler', 'All members'), ''), ...members.map(m => new Option(`@${m.name}`, m.name)));
  if (colors.has(previous)) filter.value = previous;
  $('count-team').textContent = members.length;
  $('team').replaceChildren(...members.map(({ name, state, stage, group, observer, tokens, turns, maxTokens, maxTurns, budget, limit, interrupted }) => {
    const row = memberButton(name, 'item');
    const text = el('span', 'text');
    const task = current.view.workstreams.find(w => w.owners.includes(name));
    text.append(el('span', `name ${colors.get(name)}`, name),
      el('span', 'seq', ` · ${states[state]}${group ? ' · @' + group : ''}`));
    if (task) text.append(el('span', `stage ${stage}`, ` · ${t('Görev', 'Task')}: ${task.title} (${states[stage]})`));
    if (observer) text.append(el('span', 'seq', t(' · Gözlemci', ' · Observer')));
    if (interrupted) text.append(el('span', 'seq', ' · ' + t('kesildi', 'interrupted')));
    const usage = tokens && Object.keys(tokens).length
      ? Object.entries(tokens).sort(([a], [b]) => a.localeCompare(b)).map(([model, n]) => `${model} ${n}`).join(', ')
      : t('bilinmiyor', 'unknown');
    text.append(el('span', 'seq', ` · ${t('Bildirilen token', 'Reported tokens')}: ${usage}`));
    const capParts = [];
    if (maxTokens !== undefined) {
      const totalTokens = tokens ? Object.values(tokens).reduce((sum, n) => sum + (Number.isFinite(n) && n > 0 ? n : 0), 0) : 0;
      capParts.push(`${t('token', 'tokens')} ${totalTokens}/${maxTokens}`);
    }
    if (maxTurns !== undefined) {
      capParts.push(`${t('tur', 'turns')} ${turns ?? 0}/${maxTurns}`);
    }
    if (capParts.length) text.append(el('span', 'seq', ` · ${t('Bütçe', 'Budget')}: ${capParts.join(' · ')}`));
    if (budget) {
      const scope = budget.scope === 'team' ? t('ekip', 'team') : t('rol', 'role');
      const metric = budget.metric === 'turns' ? t('tur', 'turns') : t('token', 'tokens');
      text.append(el('span', 'stage blocked', ` · ${t('Bütçe duraklatması', 'Budget paused')} (${scope} ${metric} ${budget.used}/${budget.limit})`));
    }
    if (limit) {
      const label = limit.kind === 'quota' ? t('Kota doldu', 'Quota exhausted') : t('Geçici bekleme', 'Temporary wait');
      const left = limit.remainingSeconds !== undefined ? ` · ${limit.remainingSeconds}${t(' sn', 's')}` : '';
      text.append(el('span', 'seq', ` · ${label} (${limit.model})${left}`));
    }
    row.append(avatar(name), text);
    return row;
  }));
}

function badgeLabel(post) {
  return post.final ? t('Sonuç', 'Result') : post.brief ? t('Atama', 'Assignment') : states[post.stage] || '';
}

function postNode(post) {
  const item = el('article', 'item');
  const text = el('div', 'text');
  const head = el('header');
  head.append(memberButton(post.author, `name ${colors.get(post.author)}`, post.author), el('span', 'seq', `#${post.id}`));
  const label = badgeLabel(post);
  if (label) head.append(el('span', `stage ${post.stage || ''}`, label));
  const time = el('time', null, clock.format(post.time));
  time.dateTime = new Date(post.time).toISOString();
  head.append(time);
  const body = el('p');
  body.dir = 'auto';
  for (const part of post.body.split(/(`[^`\n]+`|@[\w-]+)/g)) {
    if (part.startsWith('@')) body.append(el('span', 'tag', part));
    else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) body.append(el('code', null, part.slice(1, -1)));
    else body.append(part);
  }
  text.append(head, body);
  item.append(avatar(post.author), text);
  return item;
}

// Recount resolved recipients after filtering; a textual @ inside code isn't a link.
function visibleLinks(posts) {
  const links = new Map();
  for (const { author: from, to: recipients } of posts) {
    for (const to of recipients) {
      if (from === to) continue;
      const key = `${from}:${to}`;
      const edge = links.get(key);
      if (edge) edge.count++;
      else links.set(key, { from, to, count: 1 });
    }
  }
  return [...links.values()];
}

function renderFeed() {
  const member = $('filter').value;
  const query = $('search').value.trim().toLocaleLowerCase(language);
  const posts = current.posts.filter(post => {
    if (member && member !== post.author && !post.to.includes(member)) return false;
    if (!query) return true;
    if (/^#\d+$/.test(query)) return `#${post.id}` === query;
    return `@${post.author} ${post.body} ${badgeLabel(post)}`.toLocaleLowerCase(language).includes(query);
  });
  $('count-feed').textContent = current.meta.totalPosts > posts.length ? `${posts.length}/${current.meta.totalPosts}` : posts.length;
  $('posts').replaceChildren(...posts.reverse().map(postNode));
  if (!posts.length) $('posts').append(el('p', 'empty', member || query
    ? t('Eşleşen mesaj yok.', 'No matching messages.') : t('Henüz ortak mesaj yok.', 'No shared messages yet.')));
  for (const button of document.querySelectorAll('[data-member]')) {
    button.setAttribute('aria-pressed', String(button.dataset.member === member));
  }
  edges = member || query ? visibleLinks(posts) : current.edges;
  $('connections').hidden = !edges.length;
  $('edges').replaceChildren(...edges.map(edge => el('li', null, `${edge.from} → ${edge.to} · ${edge.count}`)));
  const count = current.members.length;
  $('graph-meta').textContent = `${count} ${t('üye', count === 1 ? 'member' : 'members')} · ${edges.length} ${t('bağ', edges.length === 1 ? 'link' : 'links')}`;
  drawGraph();
}

function renderNodes(members) {
  $('nodes').replaceChildren(...members.map(({ name, state }) => {
    const button = memberButton(name, colors.get(name));
    button.title = `@${name} · ${states[state]}`;
    button.append(avatar(name, state === 'working' ? 'node busy' : 'node'), el('span', 'node-name', name));
    return button;
  }));
}

function drawGraph() {
  const graph = $('graph');
  const nodes = $('nodes').children;
  const width = graph.clientWidth;
  if (!width) return;
  const columns = Math.min(4, Math.max(2, Math.floor(width / 90)));
  const grid = nodes.length > 8;
  graph.style.minHeight = grid ? `${Math.ceil(nodes.length / columns) * 96}px` : '';
  const height = graph.clientHeight;
  const positions = new Map();
  const hub = nodes[0]?.dataset.member === 'coordinator';
  const others = nodes.length - Number(hub);
  for (let i = 0; i < nodes.length; i++) {
    const button = nodes[i];
    let x = width / 2, y = height / 2;
    if (grid) {
      x = (i % columns + .5) * width / columns;
      y = (Math.floor(i / columns) + .5) * height / Math.ceil(nodes.length / columns);
    } else if (i || !hub) {
      const angle = others === 1 ? 0 : Math.PI * (2 * (i - Number(hub)) / others + (others === 4 ? 1.25 : 1));
      x += (width / 2 - 48) * Math.cos(angle);
      y += (height / 2 - 44) * Math.sin(angle);
    }
    button.style.left = `${x}px`;
    button.style.top = `${y}px`;
    positions.set(button.dataset.member, { x, y: y - 10 });
  }
  const links = $('links');
  links.replaceChildren();
  for (const { from, to, count } of edges) {
    const a = positions.get(from), b = positions.get(to);
    if (!a || !b) continue;
    const distance = Math.hypot(b.x - a.x, b.y - a.y);
    const dx = (b.x - a.x) / distance, dy = (b.y - a.y) / distance;
    const mx = (a.x + b.x) / 2 - dy * 19, my = (a.y + b.y) / 2 + dx * 19;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M${a.x} ${a.y} Q${mx} ${my} ${b.x - dx * 27} ${b.y - dy * 27}`);
    path.setAttribute('stroke-width', Math.min(4, 1.5 + Math.log2(count) / 2));
    if (from !== 'coordinator' && to !== 'coordinator') path.classList.add('flow');
    links.append(path);
  }
}

function showFrame(index) {
  const frame = frames[index];
  selectedImage = frame.url;
  $('preview').src = frame.url;
  $('preview').alt = frame.caption;
  $('position').textContent = `${index + 1} / ${frames.length}`;
  $('caption').textContent = `#${frame.seq} · ${frame.caption}`;
  $('prev').disabled = index === 0;
  $('next').disabled = index === frames.length - 1;
  if (!$('lightbox').open) $('lightbox').showModal();
}

function renderMedia(next) {
  $('count-media').textContent = next.length;
  if (frames.length && frames.length === next.length && frames.every((f, i) => f.url === next[i].url && f.caption === next[i].caption)) return;
  frames = next;
  $('media').replaceChildren(...frames.map((frame, index) => {
    const button = el('button');
    const thumb = el('img');
    thumb.alt = frame.caption;
    thumb.loading = 'lazy';
    thumb.src = frame.url;
    button.append(thumb, el('span', null, `#${frame.seq} · ${frame.caption}`));
    button.onclick = () => showFrame(index);
    return button;
  }));
  if (!frames.length) $('media').append(el('p', 'empty', t('Henüz görüntü yok.', 'No screenshots yet.')));
  if ($('lightbox').open) {
    const index = frames.findIndex(f => f.url === selectedImage);
    if (index < 0) $('lightbox').close();
    else showFrame(index);
  }
}

function render(snapshot) {
  current = snapshot;
  setLanguage(snapshot.language);
  $('dashboard').hidden = false;
  colors.clear();
  let index = 0;
  for (const { name } of snapshot.members) colors.set(name, name === 'coordinator' ? 'hub' : `color${index++ % 6}`);
  renderTeam(snapshot.members);
  renderMission(snapshot.view);
  renderNodes(snapshot.members);
  renderFeed();
  renderMedia(snapshot.view.reel.frames);
}

function status() {
  const pill = $('connection');
  pill.className = !connected ? 'failed' : paused ? 'paused' : 'live';
  if (!connected) pill.textContent = t('Bağlantı kesildi', 'Disconnected');
  else if (paused) pill.textContent = latest === current ? states.paused : t('Güncelleme var', 'Update available');
  else if (current.meta.stopped) pill.textContent = t('Durduruldu', 'Stopped');
  else if (current.meta.completed) pill.textContent = states.done;
  else pill.textContent = `${current.members.filter(m => m.state === 'working').length} ${t('aktif', 'active')}`;
  $('pause').hidden = !latest;
  $('pause').textContent = paused ? t('Devam et', 'Resume') : t('Duraklat', 'Pause');
  $('pause').title = paused ? t('Son güncellemeyi göster (P)', 'Show the latest update (P)')
    : t('Yalnızca panel güncellemelerini duraklat (P)', 'Pause dashboard updates only (P)');
  $('pause').setAttribute('aria-pressed', String(paused));
}

setLanguage(document.documentElement.lang);
for (const button of tabs) button.onclick = () => showTab(button.dataset.tab);
$('search').oninput = $('filter').onchange = () => {
  renderFeed();
  $('posts').scrollTop = 0;
};
$('dashboard').onclick = event => {
  const button = event.target.closest('[data-member], #reset');
  if (!button) return;
  const name = button.dataset.member;
  $('filter').value = name && name !== $('filter').value ? name : '';
  if (!name) $('search').value = '';
  showTab('feed');
  renderFeed();
  $('posts').scrollTop = 0;
  if (button.closest('#topics, .chart')) $('activity').scrollIntoView({ block: 'nearest' });
};
$('prev').onclick = () => showFrame(frames.findIndex(f => f.url === selectedImage) - 1);
$('next').onclick = () => showFrame(frames.findIndex(f => f.url === selectedImage) + 1);
$('close').onclick = () => $('lightbox').close();
$('lightbox').onkeydown = event => {
  if (event.key === 'ArrowLeft') $('prev').click();
  if (event.key === 'ArrowRight') $('next').click();
};
document.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || !current || $('lightbox').open || event.target.matches('input, select')) return;
  if (event.key === 'p') $('pause').click();
  if (event.key === '/') {
    event.preventDefault();
    showTab('feed');
    $('search').focus();
  }
});
new ResizeObserver(drawGraph).observe($('graph'));
$('pause').onclick = () => {
  paused = !paused;
  if (!paused && latest !== current) render(latest);
  status();
};
const events = new EventSource('events');
events.onmessage = event => {
  latest = JSON.parse(event.data);
  connected = true;
  if (!paused) render(latest);
  status();
};
events.onerror = () => {
  connected = false;
  status();
};
