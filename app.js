'use strict';

const byId = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const fragment = new URLSearchParams(location.hash.slice(1));
const scenarioId = params.get('scenario') ?? '1';
const directoryRoute = !params.has('scenario') && !params.has('room') && !fragment.has('key') && !fragment.has('t');
let roomId = params.get('room');
let teacherKey = fragment.get('key');
let student = Boolean(roomId && !teacherKey && !fragment.has('t'));
let outline;
let stageIndex = 0;
let hintIndex = 0;
let activeHints = [];
let revision = -1;
let busy = false;
let polling = false;
let pollTimer;
let copiedTimer;
let noticeKind = '';
const svgNS = 'http://www.w3.org/2000/svg';

function icon(name) {
  const svg = document.createElementNS(svgNS,'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden','true');
  const use = document.createElementNS(svgNS,'use');
  use.setAttribute('href','#i-' + name);
  svg.append(use);
  return svg;
}

function buttonLabel(button, name, label) {
  button.replaceChildren(icon(name), document.createTextNode(label));
}

function api(path, {method = 'GET', body, auth = false} = {}) {
  return classroomApi(path, {method, body, key: auth ? teacherKey : null});
}

function showNotice(message = '', retry, kind = 'action') {
  const target = byId('notice');
  noticeKind = message ? kind : '';
  target.textContent = message;
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'inline-action';
    button.textContent = 'Повторить';
    button.addEventListener('click', retry);
    target.append(' ',button);
  }
  target.hidden = !message;
}

function classroomURL() {
  const url = new URL(location.pathname,location.origin);
  if (scenarioId !== '1') url.searchParams.set('scenario', scenarioId);
  return url;
}

function participantLink() {
  const url = classroomURL();
  url.searchParams.set('room',roomId);
  return url;
}

function roomPath() { return '/api/rooms/' + encodeURIComponent(roomId); }
function pad(number) { return String(number).padStart(2,'0'); }
function stageNow() { return outline.stages[stageIndex]; }
function hintNow() { return stageNow().hints[hintIndex]; }
function amount(n) {
  if (n % 100 >= 11 && n % 100 <= 14) return n + ' подсказок';
  return n + (n % 10 === 1 ? ' подсказка' : n % 10 >= 2 && n % 10 <= 4 ? ' подсказки' : ' подсказок');
}
function setRole() {
  byId('role').hidden = false;
  byId('catalog-link').hidden = student;
  byId('role-text').textContent = student ? 'Участник' : 'Преподаватель';
  byId('room-controls').hidden = student;
  if (student) byId('teacher')?.remove();
}

function textElement(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function setScenarioTitle(title) {
  if (title && byId('scenario-title').textContent !== title) {
    byId('scenario-title').textContent = title;
    document.title = title + ' · Киберпрактикум';
  }
}

async function openDirectory() {
  try {
    const response = await fetch('./scenarios/index.json', {cache:'no-cache'});
    if (!response.ok) throw new Error('Список сценариев недоступен');
    const scenarios = await response.json();
    const icons = ['network', 'monitor', 'page', 'broadcast', 'book', 'user'];
    const grid = byId('scenario-grid');
    grid.replaceChildren();
    scenarios.forEach((scenario,index) => {
      const link = document.createElement('a');
      link.className = 'scenario-card';
      link.href = '?scenario=' + encodeURIComponent(scenario.id);
      const head = textElement('div', '', 'scenario-card-head');
      head.append(textElement('span','Сценарий ' + pad(Number(scenario.id))), icon(icons[index] || 'book'));
      link.append(head, textElement('h3', scenario.title), textElement('p', scenario.focus));
      grid.append(link);
    });
    byId('directory').hidden = false;
    showNotice();
  } catch {
    showNotice('Не удалось загрузить список сценариев.', openDirectory);
  } finally { byId('loading').hidden = true; }
}

function renderExtra(container, hint) {
  container.replaceChildren();
  if (hint.steps?.length) {
    const steps = document.createElement('ol');
    steps.className = 'solution-steps';
    for (const step of hint.steps) {
      const item = document.createElement('li');
      for (const [index, part] of step.split('`').entries()) {
        item.append(index % 2 ? textElement('code', part) : document.createTextNode(part));
      }
      steps.append(item);
    }
    container.append(steps);
  }
  if (hint.result) {
    const result = textElement('p', '', 'solution-result');
    result.append(textElement('strong', 'Проверка результата'), document.createTextNode(hint.result));
    container.append(result);
  }
  if (hint.image) {
    const figure = document.createElement('figure');
    figure.className = 'hint-figure';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'image-link';
    open.setAttribute('aria-label', 'Увеличить скриншот. ' + hint.image.alt);
    const image = document.createElement('img');
    image.src = hint.image.src;
    image.alt = hint.image.alt;
    image.loading = 'lazy';
    open.append(image);
    open.addEventListener('click', () => {
      const dialog = byId('image-dialog');
      dialog.dataset.card = hint.id;
      byId('image-full').src = hint.image.src;
      byId('image-full').alt = hint.image.alt;
      byId('image-full').style.width = image.naturalWidth ? Math.round(image.naturalWidth * 1.6) + 'px' : 'auto';
      byId('image-caption').textContent = hint.image.caption || '';
      dialog.showModal();
    });
    const caption = textElement('figcaption', hint.image.caption || '');
    caption.append(textElement('span', 'Нажмите, чтобы увеличить', 'zoom-note'));
    figure.append(open, caption);
    container.append(figure);
  }
}

function renderStages() {
  const list = byId('stage-list');
  list.replaceChildren();
  byId('stage-count').textContent = outline.stages.length;
  for (const [index, stage] of outline.stages.entries()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'stage-btn';
    const number = document.createElement('span');
    number.className = 'stage-number';
    number.textContent = pad(index + 1);
    const words = document.createElement('span');
    const title = document.createElement('span');
    title.className = 'stage-name';
    title.textContent = stage.title;
    const count = document.createElement('span');
    count.className = 'stage-small';
    count.textContent = amount(stage.hints.length);
    words.append(title,count);
    button.append(number,words,icon('chevron'));
    button.addEventListener('click',() => {
      if (stageIndex === index) return;
      stageIndex = index; hintIndex = 0;
      renderSelection(true);
    });
    list.append(button);
  }
}

function renderSelection(newStage) {
  const stage = stageNow();
  const hint = hintNow();
  Array.from(byId('stage-list').children).forEach((button,index) => {
    button.classList.toggle('selected',index === stageIndex);
    button.setAttribute('aria-current',index === stageIndex ? 'step' : 'false');
  });
  byId('stage-meta').textContent = 'Этап ' + pad(stageIndex + 1);
  byId('stage-title').textContent = stage.title;
  byId('stage-summary').textContent = stage.summary || '';
  byId('stage-summary').hidden = !stage.summary;
  const tabs = byId('hint-list');
  if (newStage) {
    tabs.replaceChildren();
    stage.hints.forEach((card,index) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'hint-tab';
      if (card.kind === 'solution') {
        const solutions = stage.hints.filter(item => item.kind === 'solution');
        tab.textContent = solutions.length === 1 ? 'Что сделать' : 'Решение ' + (solutions.indexOf(card) + 1);
        tab.classList.add('solution-tab');
      } else {
        tab.textContent = 'Подсказка ' + (index + 1);
      }
      tab.title = card.title;
      tab.addEventListener('click',() => { hintIndex = index; renderSelection(false); });
      tabs.append(tab);
    });
  }
  Array.from(tabs.children).forEach((tab,index) => {
    tab.classList.toggle('selected',index === hintIndex);
    tab.setAttribute('aria-pressed',String(index === hintIndex));
  });
  byId('hint-title').textContent = hint.title;
  byId('hint-text').textContent = hint.text;
  renderExtra(byId('hint-extra'), hint);
  byId('hint-source').textContent = hint.source || '';
  byId('source-details').hidden = !hint.source;
  byId('source-details').open = false;
  renderControls();
}

function renderControls() {
  if (!outline || student) return;
  const roomButton = byId('room-action');
  roomButton.disabled = busy;
  buttonLabel(roomButton,roomId ? 'share' : 'play',roomId ? 'Ссылка для участников' : 'Начать занятие');
  byId('room-status').textContent = roomId ? 'Занятие идёт' : '';
  const showing = activeHints.some(card => card.id === hintNow().id);
  const publish = byId('publish');
  publish.disabled = busy || showing;
  buttonLabel(publish,showing ? 'check' : 'broadcast',showing ? 'Показано участникам' : 'Показать участникам');
  byId('hide').hidden = !showing;
  byId('hide').disabled = busy;
  byId('hide-all').disabled = busy;
  Array.from(byId('hint-list').children).forEach((tab, index) => {
    const card = stageNow().hints[index];
    const visible = activeHints.some(item => item.id === card.id);
    tab.classList.toggle('is-open', visible);
    tab.setAttribute('aria-label', tab.textContent + '. ' + card.title + (visible ? '. Видно группе.' : ''));
  });
  byId('preview-label').textContent = showing ? 'На экране участников' : 'Предпросмотр';
  byId('broadcast-state').textContent = !roomId ? 'При первом показе откроется занятие для группы.'
    : activeHints.length ? 'На экране группы · ' + amount(activeHints.length) : 'Участники ожидают подсказку.';
}

function selectOpenCard(card) {
  const s = outline.stages.findIndex(stage => stage.id === card.stageId);
  if (s < 0) return;
  const h = outline.stages[s].hints.findIndex(item => item.id === card.id);
  if (h < 0) return;
  stageIndex = s;
  hintIndex = h;
  renderSelection(true);
}

function renderOpenList() {
  byId('open-cards').hidden = !activeHints.length;
  byId('open-summary').textContent = 'Открытые подсказки (' + activeHints.length + ')';
  const list = byId('open-list');
  list.replaceChildren();
  for (const card of activeHints) {
    const item = document.createElement('li');
    const select = textElement('button', card.title, 'open-item');
    select.type = 'button';
    select.addEventListener('click', () => {
      selectOpenCard(card);
      byId('hint-title').scrollIntoView({block:'center'});
    });
    item.append(select);
    list.append(item);
  }
}

function studentCard(card) {
  const article = document.createElement('article');
  article.className = 'student-card';
  article.dataset.hint = card.id;
  const type = card.kind === 'solution' ? 'Пошаговое решение' : 'Подсказка';
  const label = textElement('div', type + ' · ' + card.stageTitle, 'kicker');
  const heading = textElement('h3', card.title);
  const body = textElement('p', card.text, 'hint-text');
  const extra = document.createElement('div');
  renderExtra(extra, card);
  article.append(label, heading, body, extra);
  return article;
}

function renderStudent() {
  const list = byId('student-list');
  const ids = new Set(activeHints.map(card => card.id));
  // Keep the existing cards in place while someone reads, zooms or uses the keyboard.
  for (const article of Array.from(list.children)) {
    if (!ids.has(article.dataset.hint)) article.remove();
  }
  activeHints.forEach((card, index) => {
    if (list.children[index]?.dataset.hint === card.id) return;
    const existing = Array.from(list.children).find(article => article.dataset.hint === card.id);
    list.insertBefore(existing || studentCard(card), list.children[index] || null);
  });
  byId('student-waiting').hidden = ids.size > 0;
  byId('student-count').hidden = !ids.size;
  byId('student-count').textContent = amount(ids.size);
  const dialog = byId('image-dialog');
  if (dialog.open && !ids.has(dialog.dataset.card)) dialog.close();
}

function acceptState(state) {
  if (state.id !== roomId || state.revision <= revision) return;
  const first = revision < 0;
  revision = state.revision;
  activeHints = state.activeHints ?? (state.active ? [state.active] : []);
  if (student) {
    renderStudent();
  } else if (outline) {
    if (first && activeHints.length) selectOpenCard(activeHints.at(-1));
    renderOpenList();
    renderControls();
  }
}

function renderReferences() {
  const list = byId('reference-list');
  list.replaceChildren();
  for (const ref of outline.references || []) {
    const linked = typeof ref.url === 'string' && /^https?:\/\//i.test(ref.url);
    const item = document.createElement(linked ? 'a' : 'p');
    item.className = 'reference';
    if (linked) { item.href = ref.url; item.target = '_blank'; item.rel = 'noopener noreferrer'; }
    item.textContent = ref.title;
    list.append(item);
  }
  byId('references-button').hidden = !list.children.length;
}

async function refreshRoom() {
  if (polling || !roomId || document.hidden || (!student && !outline)) return;
  polling = true;
  try {
    const state = await api(roomPath());
    acceptState(state);
    if (student) {
      setScenarioTitle(state.scenarioTitle);
      byId('loading').hidden = true;
      byId('student').hidden = false;
      byId('sync').textContent = 'На связи';
    }
    if (noticeKind === 'sync') showNotice();
  } catch (error) {
    if (student) byId('sync').textContent = 'Нет связи';
    if (error.status === 404) {
      showNotice('Занятие по этой ссылке не найдено. Проверьте ссылку из чата.',undefined,'sync');
      byId('loading').hidden = true;
      byId('student').hidden = true;
      clearInterval(pollTimer);
    } else if (!noticeKind || noticeKind === 'sync') {
      showNotice('Связь с занятием прервалась. Пробуем подключиться снова.',undefined,'sync');
    }
  } finally { polling = false; }
}

function startPolling() {
  clearInterval(pollTimer);
  void refreshRoom();
  pollTimer = setInterval(refreshRoom,2500);
}

async function ensureRoom() {
  if (roomId) return;
  const room = await api('/api/rooms',{method: 'POST',body: {}});
  roomId = room.id; teacherKey = room.key;
  await saveTeacherAddress();
  startPolling();
}

async function saveTeacherAddress() {
  const url = classroomURL();
  try {
    url.hash = 't=' + await classroomLinks.compressTeacherKey(teacherKey);
  } catch {
    // Keep an accessible management URL when the browser only supports the full key.
    url.searchParams.set('room', roomId);
    url.hash = new URLSearchParams({key: teacherKey}).toString();
  }
  history.replaceState(null, '', url);
}

async function shareLink() {
  const url = participantLink().toString();
  try {
    await navigator.clipboard.writeText(url);
    clearTimeout(copiedTimer);
    byId('room-status').textContent = 'Ссылка скопирована';
    copiedTimer = setTimeout(() => { byId('room-status').textContent = 'Занятие идёт'; },3500);
  } catch {
    byId('share-url').value = url;
    byId('share-dialog').showModal();
    byId('share-url').select();
  }
}

async function roomAction() {
  if (busy) return;
  if (roomId) { await shareLink(); return; }
  await runAction(ensureRoom,'Не удалось начать занятие. Проверьте соединение и нажмите «Начать занятие» ещё раз.');
}

async function runAction(action,message) {
  if (busy) return;
  busy = true;
  showNotice(); renderControls();
  try { await action(); }
  catch (error) {
    if (error.status === 401 || error.status === 403) {
      showNotice('Ключ преподавателя не принят. Откройте сохранённую ссылку управления.');
    } else { showNotice(message); }
  } finally { busy = false; renderControls(); }
}

async function updateHints(body) {
  await runAction(async () => {
    await ensureRoom();
    const state = await api(roomPath(),{method:'PUT',body,auth:true});
    acceptState(state);
  },'Не удалось подтвердить обновление экрана. Проверьте связь и повторите действие.');
}

async function initialize() {
  if (directoryRoute) {
    byId('loading').textContent = 'Загружаем сценарии…';
    await openDirectory();
    return;
  }
  if (!/^[1-6]$/.test(scenarioId)) {
    byId('loading').hidden = true;
    byId('catalog-link').hidden = false;
    showNotice('Сценарий по этому адресу не найден. Откройте список «Все сценарии».');
    return;
  }
  byId('scenario-label').textContent = 'СЦЕНАРИЙ ' + pad(Number(scenarioId));
  if (fragment.has('t') && !teacherKey) {
    try {
      const restored = await classroomLinks.fromTeacherFragment(fragment.get('t'));
      if (roomId && roomId !== restored.id) throw new Error('Room mismatch');
      roomId = restored.id;
      teacherKey = restored.key;
    } catch {
      byId('loading').hidden = true;
      showNotice('Не удалось прочитать ссылку преподавателя. Проверьте, что адрес скопирован полностью.');
      return;
    }
  }
  setRole();
  byId('loading').hidden = false;
  byId('loading').textContent = 'Загружаем занятие…';
  if (student) { startPolling(); return; }
  try {
    const next = roomId ? await api(roomPath() + '/manage',{auth:true}) : await api('/api/outline');
    if (!Array.isArray(next.stages) || !next.stages.length) throw new Error('Нет этапов');
    if (roomId && teacherKey && !fragment.has('t')) await saveTeacherAddress();
    outline = next;
    setScenarioTitle(outline.title);
    renderStages();
    renderSelection(true);
    renderReferences();
    byId('teacher').hidden = false;
    byId('loading').hidden = true;
    showNotice();
    if (roomId) startPolling();
  } catch (error) {
    byId('loading').hidden = true;
    if (roomId && (error.status === 403 || error.status === 401)) {
      student = true; teacherKey = null; setRole();
      history.replaceState(null,'',participantLink());
      showNotice('Ключ преподавателя не принят. Открыт экран участника.');
      startPolling();
    } else if (error.status === 404 && roomId) {
      showNotice('Занятие по этой ссылке не найдено. Проверьте адрес.');
    } else {
      showNotice('Не удалось загрузить материалы занятия.',initialize);
    }
  }
}

byId('room-action').addEventListener('click',roomAction);
document.querySelector('.skip').addEventListener('click',event => {
  event.preventDefault();
  byId('workspace').focus();
});
byId('publish').addEventListener('click',() => updateHints({hintId:hintNow().id}));
byId('hide').addEventListener('click',() => updateHints({removeHintId:hintNow().id}));
byId('hide-all').addEventListener('click',() => updateHints({hintId:null}));
byId('close-image').addEventListener('click',() => byId('image-dialog').close());
byId('references-button').addEventListener('click',() => byId('materials').showModal());
byId('close-materials').addEventListener('click',() => byId('materials').close());
byId('close-share').addEventListener('click',() => byId('share-dialog').close());
for (const modal of document.querySelectorAll('dialog')) {
  modal.addEventListener('click',event => { if (event.target === modal) modal.close(); });
}
document.addEventListener('visibilitychange',() => { if (!document.hidden) void refreshRoom(); });
window.addEventListener('online',refreshRoom);
window.addEventListener('classroom:update',refreshRoom);
void initialize();

// The canvas is decorative and only redraws when its display size changes.
function drawSignal() {
  const canvas = byId('signal');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(window.devicePixelRatio || 1,2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr,dpr);
  const unit = Math.min(width / 395,height / 265);
  const centerX = width * .51;
  const centerY = height * .48;
  ctx.translate(centerX,centerY);
  ctx.scale(unit,unit);
  const left = -centerX / unit, right = (width-centerX) / unit;
  const top = -centerY / unit, bottom = (height-centerY) / unit;
  const dot = (x,y,r) => { ctx.moveTo(x+r,y); ctx.arc(x,y,r,0,Math.PI*2); };
  const line = (x1,y1,x2,y2) => { ctx.beginPath(); ctx.moveTo(x1,y1); ctx.lineTo(x2,y2); ctx.stroke(); };
  // Fine registration grid and crop marks evoke electronic drawing paper.
  ctx.strokeStyle = 'rgba(230,225,255,.085)'; ctx.lineWidth = .55;
  for (let x = -300; x < right; x += 32) line(x,top,x,bottom);
  for (let y = -240; y < bottom; y += 32) line(left,y,right,y);
  ctx.strokeStyle = 'rgba(228,225,255,.48)'; ctx.lineWidth = .7;
  for (const [x,y] of [[-140,-88],[122,-62],[118,83],[-142,59]]) { line(x-3.5,y,x+3.5,y); line(x,y-3.5,x,y+3.5); }

  // A low-amplitude wave flows under the object and beyond the panel crop.
  for (let row = 0; row < 31; row++) {
    ctx.fillStyle = 'rgba(204,199,255,' + (.09+.21*Math.sin(Math.PI*row/30)) + ')';
    ctx.beginPath();
    for (let x = Math.floor(left/5)*5-6; x <= right+6; x += 5) {
      const y = 55 + row*2.35 + 17*Math.sin(x/73+row*.115) + 10*Math.cos(x/31-row*.024);
      dot(x+(row%2)*2.5,y,.55);
    }
    ctx.fill();
  }
  if (directoryRoute || scenarioId !== '1') {
    const nodes = [[-121,-48],[-112,32],[-58,75],[122,29],[117,-52],[55,-85]];
    for (const [x,y] of nodes) {
      ctx.strokeStyle = 'rgba(230,225,255,.55)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x,y); ctx.lineTo(x*.7,y); ctx.lineTo(x*.33,y*.46); ctx.stroke();
      ctx.fillStyle = '#d7f58c'; ctx.beginPath(); dot(x,y,2.1); ctx.fill();
      ctx.beginPath(); dot(x,y,5); ctx.stroke();
    }
    const shield = new Path2D();
    shield.moveTo(0,-62); shield.quadraticCurveTo(25,-46,53,-44);
    shield.lineTo(53,-12); shield.quadraticCurveTo(51,30,0,58);
    shield.quadraticCurveTo(-51,30,-53,-12); shield.lineTo(-53,-44);
    shield.quadraticCurveTo(-25,-46,0,-62); shield.closePath();
    ctx.fillStyle = '#484195'; ctx.fill(shield);
    ctx.strokeStyle = '#d6d3ff'; ctx.lineWidth = 2; ctx.stroke(shield);
    ctx.save(); ctx.scale(.84,.84); ctx.strokeStyle = 'rgba(230,225,255,.58)'; ctx.setLineDash([2,4]); ctx.stroke(shield); ctx.restore();
    ctx.strokeStyle = '#d7f58c'; ctx.lineWidth = 3; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(-19,-4); ctx.lineTo(-5,10); ctx.lineTo(22,-18); ctx.stroke();
    return;
  }
  const ring = (rx,ry,y,from,to,fill,r,count) => {
    ctx.fillStyle = fill; ctx.beginPath();
    for (let i=0;i<count;i++) {
      const a = from + (to-from)*i/count;
      dot(Math.cos(a)*rx, y + Math.sin(a)*ry, r);
    }
    ctx.fill();
  };
  // Rear point rows are occluded with each platter's opaque upper surface.
  for (let disk = 2; disk >= 0; disk--) {
    const cy = -48+disk*37;
    const rx = 75, ry = 23.5;
    ctx.fillStyle = '#494294';
    ctx.beginPath(); ctx.ellipse(0,cy,rx,ry,0,0,Math.PI*2); ctx.fill();
    ctx.fillStyle = '#47408d';
    ctx.beginPath(); ctx.moveTo(-rx,cy); ctx.ellipse(0,cy,rx,ry,0,Math.PI,0,true);
    ctx.lineTo(rx,cy+18); ctx.ellipse(0,cy+18,rx,ry,0,0,Math.PI); ctx.closePath(); ctx.fill();
    for (let y=0;y<=18;y+=3) {
      ring(rx,ry,cy+y,0,Math.PI,'rgba(226,223,255,'+(y===0||y===18?.96:.63)+')',y===0||y===18?.93:.72,88);
    }
    for (let k=1;k<=10;k++) {
      ring(rx*k/10,ry*k/10,cy,0,Math.PI*2,'rgba(232,230,255,'+(k===10?.99:.53)+')',k===10?1.02:.68,Math.max(7,Math.round(k*14.2)));
    }
    if (disk === 0) {
      ring(78,24.5,cy-2,Math.PI*.98,Math.PI*1.82,'#d7f58c',1.05,69);
      ctx.strokeStyle = '#d7f58c'; ctx.lineWidth = .8;
      ctx.beginPath(); ctx.moveTo(48,cy-19); ctx.lineTo(76,cy-38); ctx.lineTo(111,cy-38); ctx.stroke();
      ctx.fillStyle = '#d7f58c'; ctx.fillRect(109.5,cy-39.5,3,3);
    }
  }
  ctx.strokeStyle = 'rgba(227,224,255,.56)'; ctx.lineWidth = .65;
  ctx.beginPath(); ctx.moveTo(-65,31); ctx.lineTo(-86,46); ctx.lineTo(-116,46); ctx.stroke();
  ctx.strokeRect(-119,44.5,3,3);
}
new ResizeObserver(drawSignal).observe(byId('signal'));
