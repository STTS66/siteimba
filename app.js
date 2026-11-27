'use strict';

/*
 * Imba Share — P2P обмен текстом и файлами через WebRTC (PeerJS).
 * Топология «звезда»: создатель комнаты (host) принимает подключения
 * и пересылает данные всем остальным участникам.
 * Всё (и текст, и файлы) передаётся кусками по 64 КБ, поэтому
 * ограничений на длину сообщения и размер файла нет.
 */

const PREFIX = 'siteimba-room-';
const CHUNK = 64 * 1024;            // размер куска
const MAX_BUFFER = 4 * 1024 * 1024; // порог буфера канала для backpressure
const PREVIEW_CHARS = 4000;         // сколько символов показывать у длинного текста

const $ = (s) => document.querySelector(s);
const ui = {
  lobby: $('#lobby'), chat: $('#chat'),
  name: $('#name'), code: $('#code'),
  createBtn: $('#createBtn'), joinBtn: $('#joinBtn'), lobbyStatus: $('#lobbyStatus'),
  roomCode: $('#roomCode'), copyLink: $('#copyLink'), peers: $('#peers'), leaveBtn: $('#leaveBtn'),
  messages: $('#messages'), text: $('#text'), sendBtn: $('#sendBtn'),
  fileInput: $('#fileInput'), dropzone: $('#dropzone'),
};

let peer = null;
let isHost = false;
let roomCode = '';
let myName = '';
let hostConn = null;            // для гостя — соединение с хостом
const conns = new Map();        // для хоста — peerId -> DataConnection
const incoming = new Map();     // tid -> состояние принимаемой передачи

/* ---------- утилиты ---------- */

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

function randomId(len = 6) {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const arr = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(arr, (n) => abc[n % abc.length]).join('');
}

function formatSize(b) {
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function timeStr(ts) {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setLobbyStatus(text, isError = false) {
  ui.lobbyStatus.textContent = text;
  ui.lobbyStatus.classList.toggle('error', isError);
}

/* ---------- отрисовка ---------- */

function scrollDown(force = false) {
  const m = ui.messages;
  const nearBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 200;
  if (force || nearBottom) m.scrollTop = m.scrollHeight;
}

function addSys(text) {
  ui.messages.append(el('div', 'sys', text));
  scrollDown();
}

function createBubble(name, ts, mine) {
  const box = el('div', 'msg' + (mine ? ' me' : ''));
  const meta = el('div', 'meta');
  meta.append(el('b', null, mine ? 'Вы' : name), el('span', null, timeStr(ts)));
  box.append(meta);
  ui.messages.append(box);
  scrollDown(mine);
  return box;
}

function renderText(box, text) {
  const body = el('div', 'body');
  const long = text.length > PREVIEW_CHARS;
  body.textContent = long ? text.slice(0, PREVIEW_CHARS) + '…' : text;
  box.append(body);

  const actions = el('div', 'actions');
  if (long) {
    const more = el('button', 'small', `Показать всё (${text.length.toLocaleString('ru-RU')} симв.)`);
    more.onclick = () => {
      const expanded = more.dataset.expanded === '1';
      body.textContent = expanded ? text.slice(0, PREVIEW_CHARS) + '…' : text;
      more.dataset.expanded = expanded ? '0' : '1';
      more.textContent = expanded ? `Показать всё (${text.length.toLocaleString('ru-RU')} симв.)` : 'Свернуть';
    };
    actions.append(more);
  }
  const copy = el('button', 'small', 'Копировать');
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(text); copy.textContent = 'Скопировано'; }
    catch { copy.textContent = 'Не удалось'; }
    setTimeout(() => (copy.textContent = 'Копировать'), 1500);
  };
  actions.append(copy);
  if (long) {
    const dl = el('button', 'small', 'Скачать .txt');
    dl.onclick = () => {
      const a = el('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      a.download = `message-${Date.now()}.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    };
    actions.append(dl);
  }
  box.append(actions);
}

function createFileView(box, fname, size) {
  const wrap = el('div', 'file');
  wrap.append(el('div', 'fname', '📄 ' + fname));
  const info = el('div', 'fsize', formatSize(size));
  const prog = el('div', 'progress');
  const bar = el('div');
  prog.append(bar);
  wrap.append(info, prog);
  box.append(wrap);
  return {
    progress(done) {
      const p = size ? Math.min(100, (done / size) * 100) : 100;
      bar.style.width = p + '%';
      info.textContent = `${formatSize(done)} из ${formatSize(size)} (${p.toFixed(0)}%)`;
    },
    finish(blob, mime, statusText) {
      prog.remove();
      info.textContent = formatSize(size) + (statusText ? ' · ' + statusText : '');
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      if (mime.startsWith('image/')) {
        const img = el('img'); img.src = url; img.alt = fname; wrap.append(img);
      } else if (mime.startsWith('video/')) {
        const v = el('video'); v.src = url; v.controls = true; wrap.append(v);
      } else if (mime.startsWith('audio/')) {
        const a = el('audio'); a.src = url; a.controls = true; wrap.append(a);
      }
      const a = el('a', 'download', '⬇ Скачать');
      a.href = url; a.download = fname;
      wrap.append(a);
      scrollDown();
    },
    fail(text) {
      prog.remove();
      info.textContent = text;
    },
  };
}

function renderPeers(list) {
  ui.peers.textContent = `👥 ${list.length}: ${list.join(', ')}`;
}

/* ---------- сеть ---------- */

function allChannels() {
  return isHost ? [...conns.values()] : hostConn ? [hostConn] : [];
}

// Отправить пакет всем (хост) или хосту (гость). except — id соединения, которому не слать.
function sendPacket(packet, except) {
  for (const c of allChannels()) {
    if (c.open && c.peer !== except) c.send(packet);
  }
}

// Ожидание, пока буферы каналов освободятся (чтобы не забить память при больших файлах)
async function waitDrain() {
  for (;;) {
    const busy = allChannels().some((c) =>
      c.open && ((c.dataChannel && c.dataChannel.bufferedAmount > MAX_BUFFER) || (c.bufferSize || 0) > 64));
    if (!busy) return;
    await sleep(15);
  }
}

function hostPeerList() {
  return [myName, ...[...conns.values()].map((c) => c.metadata?.name || 'Гость')];
}

function broadcastPeers() {
  const list = hostPeerList();
  renderPeers(list);
  sendPacket({ t: 'peers', list });
}

// Обработка входящего пакета (у всех участников)
function handlePacket(p) {
  switch (p.t) {
    case 'sys':
      addSys(p.text);
      break;
    case 'peers':
      renderPeers(p.list);
      break;
    case 'start': {
      const box = createBubble(p.name, p.ts, false);
      const st = { meta: p, chunks: [], received: 0, box, view: null };
      if (p.kind === 'file') st.view = createFileView(box, p.fname, p.size);
      else if (p.size > 1024 * 1024) {
        st.view = createFileView(box, 'Длинное сообщение', p.size); // прогресс для огромного текста
      }
      incoming.set(p.tid, st);
      break;
    }
    case 'chunk': {
      const st = incoming.get(p.tid);
      if (!st) break;
      const data = p.data instanceof ArrayBuffer ? p.data : new Uint8Array(p.data).buffer;
      st.chunks.push(data);
      st.received += data.byteLength;
      st.view?.progress(st.received);
      break;
    }
    case 'end': {
      const st = incoming.get(p.tid);
      if (!st) break;
      incoming.delete(p.tid);
      const blob = new Blob(st.chunks, { type: st.meta.mime || 'application/octet-stream' });
      st.chunks = null;
      if (st.meta.kind === 'file') {
        st.view.finish(blob, st.meta.mime || '', 'получено');
      } else {
        blob.text().then((text) => {
          if (st.view) st.box.querySelector('.file')?.remove();
          renderText(st.box, text);
          scrollDown();
        });
      }
      break;
    }
    case 'abort': {
      const st = incoming.get(p.tid);
      if (!st) break;
      incoming.delete(p.tid);
      if (st.view) st.view.fail('Передача прервана');
      else st.box.append(el('div', 'muted', 'Передача прервана'));
      break;
    }
  }
}

// Отправитель отключился посреди передачи — пометить его незавершённые передачи
function abortFrom(peerId) {
  for (const [tid, st] of incoming) {
    if (peerId === undefined || st.meta.from === peerId) { // undefined — прервать все
      handlePacket({ t: 'abort', tid });
      if (isHost) sendPacket({ t: 'abort', tid });
    }
  }
}

function setupHostConn(conn) {
  conn.on('open', () => {
    conns.set(conn.peer, conn);
    const name = conn.metadata?.name || 'Гость';
    addSys(`${name} подключился`);
    sendPacket({ t: 'sys', text: `${name} подключился` }, conn.peer);
    conn.send({ t: 'sys', text: `Вы в комнате ${roomCode}` });
    broadcastPeers();
  });
  conn.on('data', (p) => {
    if (!p || typeof p !== 'object') return;
    if (p.t === 'start') p.from = conn.peer; // хост проставляет отправителя
    if (!['start', 'chunk', 'end', 'abort'].includes(p.t)) return; // гостям разрешены только передачи
    sendPacket(p, conn.peer); // переслать остальным
    handlePacket(p);
  });
  const onGone = () => {
    if (!conns.has(conn.peer)) return;
    conns.delete(conn.peer);
    abortFrom(conn.peer);
    const name = conn.metadata?.name || 'Гость';
    addSys(`${name} вышел`);
    sendPacket({ t: 'sys', text: `${name} вышел` });
    broadcastPeers();
  };
  conn.on('close', onGone);
  conn.on('error', onGone);
}

function newPeer(id) {
  // PeerJS использует бесплатный публичный сервер сигнализации 0.peerjs.com
  return id ? new Peer(id, { debug: 1 }) : new Peer({ debug: 1 });
}

function createRoom(attempt = 0) {
  isHost = true;
  roomCode = randomId();
  setLobbyStatus('Создаю комнату…');
  peer = newPeer(PREFIX + roomCode);
  peer.on('open', () => enterChat());
  peer.on('connection', setupHostConn);
  peer.on('error', (err) => {
    if (err.type === 'unavailable-id' && attempt < 5) {
      peer.destroy();
      createRoom(attempt + 1);
      return;
    }
    handlePeerError(err);
  });
  peer.on('disconnected', () => { if (!peer.destroyed) peer.reconnect(); });
}

function joinRoom(code) {
  isHost = false;
  roomCode = code;
  setLobbyStatus('Подключаюсь…');
  peer = newPeer();
  peer.on('open', () => {
    hostConn = peer.connect(PREFIX + code, { reliable: true, metadata: { name: myName } });
    hostConn.on('open', () => enterChat());
    hostConn.on('data', (p) => { if (p && typeof p === 'object') handlePacket(p); });
    hostConn.on('close', () => {
      abortFrom(undefined);
      addSys('Создатель комнаты отключился. Комната закрыта.');
      setComposerEnabled(false);
    });
  });
  peer.on('error', handlePeerError);
}

function handlePeerError(err) {
  console.error(err);
  const msg = {
    'peer-unavailable': 'Комната не найдена. Проверьте код или попросите создателя открыть её снова.',
    'network': 'Нет связи с сервером сигнализации. Проверьте интернет.',
    'server-error': 'Сервер сигнализации недоступен. Попробуйте позже.',
    'browser-incompatible': 'Браузер не поддерживает WebRTC.',
    'socket-error': 'Ошибка соединения с сервером сигнализации.',
  }[err.type] || `Ошибка: ${err.message || err.type}`;
  if (ui.chat.classList.contains('hidden')) {
    setLobbyStatus(msg, true);
    setLobbyBusy(false);
    peer?.destroy();
  } else {
    addSys(msg);
  }
}

/* ---------- отправка ---------- */

async function sendTransfer(kind, blob, fname) {
  if (!allChannels().some((c) => c.open)) {
    if (isHost) addSys('В комнате пока никого нет — сообщение никто не получит. Отправьте ссылку собеседнику.');
    else { addSys('Нет соединения.'); return; }
  }
  const tid = randomId(12);
  const ts = Date.now();
  const start = {
    t: 'start', tid, kind, ts,
    name: myName, from: peer.id,
    fname: fname || '', size: blob.size, mime: blob.type || '',
  };

  const box = createBubble(myName, ts, true);
  let view = null;
  if (kind === 'text') {
    blob.text().then((t) => renderText(box, t));
  } else {
    view = createFileView(box, fname, blob.size);
  }

  sendPacket(start);
  let sent = 0;
  try {
    while (sent < blob.size) {
      const buf = await blob.slice(sent, sent + CHUNK).arrayBuffer();
      sendPacket({ t: 'chunk', tid, data: buf });
      sent += buf.byteLength;
      view?.progress(sent);
      await waitDrain();
    }
    sendPacket({ t: 'end', tid });
    view?.finish(kind === 'file' ? blob : null, blob.type || '', 'отправлено');
  } catch (e) {
    console.error(e);
    sendPacket({ t: 'abort', tid });
    view?.fail('Ошибка отправки');
  }
}

// Очередь, чтобы передачи шли по порядку и не мешали друг другу
let queue = Promise.resolve();
function enqueue(fn) { queue = queue.then(fn, fn); return queue; }

function sendText() {
  const text = ui.text.value;
  if (!text.trim()) return;
  ui.text.value = '';
  autoGrow();
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  enqueue(() => sendTransfer('text', blob));
}

function sendFiles(files) {
  for (const f of files) enqueue(() => sendTransfer('file', f, f.name));
}

/* ---------- переходы между экранами ---------- */

function setLobbyBusy(busy) {
  ui.createBtn.disabled = busy;
  ui.joinBtn.disabled = busy;
}

function setComposerEnabled(on) {
  ui.text.disabled = !on;
  ui.sendBtn.disabled = !on;
  ui.fileInput.disabled = !on;
}

function inviteLink() {
  return `${location.origin}${location.pathname}#${roomCode}`;
}

function enterChat() {
  ui.lobby.classList.add('hidden');
  ui.chat.classList.remove('hidden');
  ui.roomCode.textContent = roomCode;
  history.replaceState(null, '', '#' + roomCode);
  setComposerEnabled(true);
  if (isHost) {
    renderPeers([myName]);
    addSys('Комната создана. Отправьте собеседнику ссылку (кнопка «Ссылка») или код комнаты.');
    addSys('Комната работает, пока эта вкладка открыта.');
  }
  ui.text.focus();
}

function leave() {
  try { peer?.destroy(); } catch { /* ignore */ }
  history.replaceState(null, '', location.pathname);
  location.reload();
}

/* ---------- события интерфейса ---------- */

function requireName() {
  const n = ui.name.value.trim();
  if (!n) { setLobbyStatus('Введите имя', true); ui.name.focus(); return false; }
  myName = n;
  store.set('imba-name', n);
  return true;
}

ui.createBtn.onclick = () => {
  if (!requireName()) return;
  setLobbyBusy(true);
  createRoom();
};

ui.joinBtn.onclick = () => {
  if (!requireName()) return;
  const code = ui.code.value.trim().toLowerCase().replace(/^.*#/, '');
  if (!code) { setLobbyStatus('Введите код комнаты', true); ui.code.focus(); return; }
  setLobbyBusy(true);
  joinRoom(code);
};

ui.code.addEventListener('keydown', (e) => { if (e.key === 'Enter') ui.joinBtn.click(); });
ui.name.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') (ui.code.value.trim() ? ui.joinBtn : ui.createBtn).click();
});

ui.copyLink.onclick = async () => {
  try {
    await navigator.clipboard.writeText(inviteLink());
    ui.copyLink.textContent = 'Скопировано!';
  } catch {
    prompt('Скопируйте ссылку:', inviteLink());
  }
  setTimeout(() => (ui.copyLink.textContent = 'Ссылка'), 1500);
};

ui.leaveBtn.onclick = () => {
  if (confirm('Выйти из комнаты? История сообщений не сохраняется.')) leave();
};

ui.sendBtn.onclick = sendText;
ui.text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendText(); }
});

function autoGrow() {
  ui.text.style.height = 'auto';
  ui.text.style.height = Math.min(ui.text.scrollHeight, window.innerHeight * 0.4) + 'px';
}
ui.text.addEventListener('input', autoGrow);

ui.fileInput.addEventListener('change', () => {
  sendFiles([...ui.fileInput.files]);
  ui.fileInput.value = '';
});

// Вставка файлов из буфера обмена (например, скриншотов)
ui.text.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); sendFiles(files); }
});

// Drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (ui.chat.classList.contains('hidden') || ui.text.disabled) return;
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  ui.dropzone.classList.remove('hidden');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) ui.dropzone.classList.add('hidden');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  ui.dropzone.classList.add('hidden');
  if (ui.chat.classList.contains('hidden') || ui.text.disabled) return;
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) sendFiles(files);
});

window.addEventListener('beforeunload', (e) => {
  if (peer && !peer.destroyed && (isHost ? conns.size : hostConn?.open)) {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ---------- старт ---------- */

ui.name.value = store.get('imba-name') || '';
const hashCode = location.hash.slice(1).trim();
if (hashCode) {
  ui.code.value = hashCode;
  setLobbyStatus('Вас пригласили в комнату — введите имя и нажмите «Войти».');
}
(ui.name.value ? (hashCode ? ui.joinBtn : ui.name) : ui.name).focus();

if (typeof Peer === 'undefined') {
  setLobbyStatus('Не удалось загрузить библиотеку PeerJS. Проверьте интернет.', true);
  setLobbyBusy(true);
}
