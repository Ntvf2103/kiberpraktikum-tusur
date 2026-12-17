'use strict';

// Keep provider requests separate from classroom URLs, which can carry the teacher key.
window.classroomApi = (() => {
  // Both relays use the same signed snapshots. Read either so old invitations
  // still work and connected students follow a teacher who switches relays.
  const relays = ['https://ntfy.tedomum.fr', 'https://ntfy.sh'];
  const curve = {name: 'ECDSA', namedCurve: 'P-256'};
  const algorithm = {name: 'ECDSA', hash: 'SHA-256'};
  const encoder = new TextEncoder();
  const retention = 12 * 60 * 60 * 1000;
  const rooms = new Map();
  const scenario = new URL(document.baseURI).searchParams.get('scenario') ?? '1';
  let catalog;
  let cards;
  let title;

  function failure(status, message) {
    return Object.assign(new Error(message), {status});
  }
  function encode(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }
  function decode(value) {
    if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error('Invalid key');
    return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), character => character.charCodeAt(0));
  }
  async function fetchChecked(url, options = {}) {
    const response = await fetch(url, {
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(14000), ...options
    });
    if (!response.ok) throw failure(response.status, 'Ошибка соединения (' + response.status + ')');
    return response;
  }
  async function lessons() {
    if (!/^[1-6]$/.test(scenario)) throw failure(404, 'Сценарий не найден.');
    const file = scenario === '1' ? 'content.json?v=5' : 'scenarios/' + scenario + '.json?v=9';
    if (!catalog) catalog = fetchChecked(new URL(file, document.baseURI)).then(response => response.json()).then(data => {
      title = data.title;
      cards = new Map(data.stages.flatMap((stage, index) => stage.hints.map(card =>
        [card.id, {...card, stageId: stage.id, stageTitle: stage.title, stageNumber: index + 1}]
      )));
      return data;
    }).catch(error => { catalog = undefined; throw error; });
    return catalog;
  }
  function scopedId(id) { return scenario === '1' ? id : 's' + scenario + ':' + id; }
  function storageName(id) { return 'praktikum:state:v1:' + scopedId(id); }
  function signedBytes(id, record) {
    const data = record.v === 2 ? ['praktikum-v2', scopedId(id), record.revision, record.hintIds]
      : ['praktikum-v1', id, record.revision, record.hintId];
    return encoder.encode(JSON.stringify(data));
  }
  function idsOf(record) {
    if (!record) return [];
    // A signed room snapshot may also contain cards retired in a later course revision.
    const ids = record.v === 2 ? record.hintIds : [record.hintId];
    return ids.filter(id => cards.has(id));
  }
  function validSelection(record) {
    const isId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(id);
    if (record.v === undefined) return scenario === '1' && (record.hintId === null || isId(record.hintId));
    return record.v === 2 && Array.isArray(record.hintIds) && record.hintIds.length <= 128 &&
      record.hintIds.every(isId) && new Set(record.hintIds).size === record.hintIds.length;
  }
  function timeOf(record) { return Math.floor(record.revision / 1024); }
  function isNewer(next, previous) {
    return !previous || next.revision > previous.revision ||
      (next.revision === previous.revision && next.signature > previous.signature);
  }
  function notice() { window.dispatchEvent(new Event('classroom:update')); }

  async function accept(room, record, local = false) {
    if (!record || !Number.isSafeInteger(record.revision) || record.revision <= 0 ||
      !validSelection(record) ||
      typeof record.signature !== 'string' || record.signature.length !== 86 || !isNewer(record, room.latest)) return false;
    // An attacker can repost an old valid message to the public relay; the signed timestamp limits replays.
    const age = Date.now() - timeOf(record);
    if (age < -300000 || (!local && age > retention)) return false;
    let verified = false;
    try {
      verified = await crypto.subtle.verify(algorithm, room.publicKey, decode(record.signature),
        signedBytes(room.id, record));
    } catch { return false; }
    if (!verified || !isNewer(record, room.latest)) return false;
    room.latest = record.v === 2
      ? {v: 2, revision: record.revision, hintIds: [...record.hintIds], signature: record.signature}
      : {revision: record.revision, hintId: record.hintId, signature: record.signature};
    room.version++;
    try {
      const name = storageName(room.id);
      if (isNewer(room.latest, JSON.parse(localStorage.getItem(name)))) {
        localStorage.setItem(name, JSON.stringify(room.latest));
      }
    } catch {}
    return true;
  }
  async function restore(room) {
    try {
      const record = JSON.parse(localStorage.getItem(storageName(room.id)));
      await accept(room, record, true);
    } catch {}
  }
  async function roomFor(id) {
    await lessons();
    if (rooms.has(id)) return rooms.get(id);
    const opening = (async () => {
      let raw;
      let publicKey;
      try {
        raw = decode(id);
        if (raw.length !== 65 || raw[0] !== 4 || encode(raw) !== id) throw Error();
        publicKey = await crypto.subtle.importKey('raw', raw, curve, false, ['verify']);
      } catch { throw failure(404, 'Некорректная ссылка занятия.'); }
      const digest = await crypto.subtle.digest('SHA-256', scenario === '1' ? raw : encoder.encode(scopedId(id)));
      const channels = relays.map(relay => ({
        url: relay + '/praktikum-' + encode(digest), source: null, live: false,
        lastPoll: 0, nextPoll: 0, poll: null, retryDelay: 10000, streamRetry: 0
      }));
      const room = {
        id, publicKey, channels, preferred: channels[0], version: 0, latest: null,
        signingKey: null, signedWith: null, write: Promise.resolve()
      };
      await restore(room);
      return room;
    })();
    rooms.set(id, opening);
    try { return await opening; } catch (error) { rooms.delete(id); throw error; }
  }
  async function authorize(room, secret) {
    if (room.signingKey && secret === room.signedWith) return;
    try {
      const key = await crypto.subtle.importKey('pkcs8', decode(secret), curve, true, ['sign']);
      const jwk = await crypto.subtle.exportKey('jwk', key);
      const raw = new Uint8Array([4, ...decode(jwk.x), ...decode(jwk.y)]);
      if (encode(raw) !== room.id) throw Error();
      room.signingKey = key;
      room.signedWith = secret;
    } catch { throw failure(403, 'Неверный ключ преподавателя.'); }
  }
  async function ingest(room, line) {
    try {
      if (typeof line !== 'string' || line.length > 7000) return false;
      const envelope = JSON.parse(line);
      if (envelope.event !== 'message' || typeof envelope.message !== 'string' || envelope.message.length > 4000) return false;
      return await accept(room, JSON.parse(envelope.message));
    } catch { return false; }
  }
  function subscribe(room, channel) {
    if (channel.source || !window.EventSource || Date.now() < channel.streamRetry) return;
    const source = new EventSource(channel.url + '/sse?since=all');
    channel.source = source;
    source.onopen = () => { channel.live = true; notice(); };
    source.onmessage = async event => { if (await ingest(room, event.data)) notice(); };
    source.onerror = () => {
      source.close();
      channel.live = false;
      channel.source = null;
      channel.streamRetry = Date.now() + 30000;
      channel.nextPoll = Math.min(channel.nextPoll, Date.now() + 5000);
    };
  }
  async function pollChannel(room, channel, force) {
    if (channel.poll) return channel.poll;
    if (channel.lastPoll) subscribe(room, channel);
    if (!force && channel.live && channel.lastPoll) return;
    if ((!force || channel.retryDelay > 10000) && Date.now() < channel.nextPoll) {
      if (channel.lastPoll && Date.now() - channel.lastPoll <= 35000) return;
      throw failure(503, 'Восстанавливаем соединение.');
    }
    channel.poll = (async () => {
      try {
        const response = await fetchChecked(channel.url + '/json?poll=1&since=all', {signal: AbortSignal.timeout(4500)});
        const lines = (await response.text()).split('\n');
        let changed = false;
        // Arrival order is not authority: an old signed snapshot may be replayed last.
        for (const line of lines.reverse()) if (await ingest(room, line)) changed = true;
        if (changed) notice();
        channel.lastPoll = Date.now();
        channel.nextPoll = Date.now() + 30000;
        channel.retryDelay = 10000;
        subscribe(room, channel);
      } catch (error) {
        channel.nextPoll = Date.now() + channel.retryDelay;
        channel.retryDelay = Math.min(120000, channel.retryDelay * 2);
        throw error;
      } finally { channel.poll = null; }
    })();
    return channel.poll;
  }
  async function sync(room, force = false) {
    const reads = room.channels.map(channel => pollChannel(room, channel, force));
    // A slow backup must not delay a live viewer. Before a write merge both
    // histories by verified revision so a late reply cannot erase newer cards.
    if (!force && !room.signingKey && room.latest) return Promise.any(reads);
    const results = await Promise.allSettled(reads);
    const connected = results.filter(result => result.status === 'fulfilled').length;
    if (!connected || (!room.signingKey && !room.latest && connected < reads.length)) {
      throw failure(503, 'Нет связи с занятием.');
    }
  }
  function state(room) {
    const fresh = room.latest && Date.now() - timeOf(room.latest) <= retention;
    if (room.fresh !== fresh) { room.fresh = fresh; room.version++; }
    const activeHints = fresh ? idsOf(room.latest).map(id => cards.get(id)) : [];
    return {id: room.id, scenarioTitle: title, activeHints, active: activeHints.at(-1) || null, revision: room.version};
  }
  function enqueue(room, task) {
    // Serialize writes in this tab and across other teacher tabs on the same origin.
    const result = room.write.then(() => {
      const locks = window.navigator?.locks;
      return locks ? locks.request('praktikum:write:' + scopedId(room.id), task) : task();
    });
    room.write = result.catch(() => {});
    return result;
  }
  async function publish(room, hintIds) {
    const random = crypto.getRandomValues(new Uint16Array(1))[0] % 1024;
    const revision = Math.max(Date.now() * 1024 + random, (room.latest?.revision || 0) + 1);
    const record = {v: 2, revision, hintIds};
    record.signature = encode(await crypto.subtle.sign(algorithm, room.signingKey, signedBytes(room.id, record)));
    const body = JSON.stringify(record);
    for (const channel of [room.preferred, ...room.channels.filter(c => c !== room.preferred)]) {
      try {
        const response = await fetchChecked(channel.url, {method: 'POST', body, signal: AbortSignal.timeout(6000)});
        const receipt = await response.json();
        if (receipt.event !== 'message' || receipt.message !== body) continue;
        room.preferred = channel;
        channel.nextPoll = 0;
        channel.retryDelay = 10000;
        await accept(room, record);
        notice();
        return state(room);
      } catch {
        // A provider can reject an otherwise valid publication even when its
        // health endpoint and reads still work. Retry the identical signed state.
      }
    }
    throw failure(503, 'Публикация не подтверждена.');
  }
  function renewIfNeeded(room) {
    const fresh = () => room.latest && Date.now() - timeOf(room.latest) < retention - 3600000;
    if (fresh()) return;
    return enqueue(room, async () => {
      await restore(room);
      await sync(room, true);
      if (!fresh()) await publish(room, idsOf(room.latest));
    });
  }
  function update(room, body) {
    if (!body || Object.hasOwn(body, 'hintId') === Object.hasOwn(body, 'removeHintId')) {
      throw failure(400, 'Неизвестная операция с подсказками.');
    }
    const remove = Object.hasOwn(body, 'removeHintId');
    const id = remove ? body.removeHintId : body.hintId;
    const clear = !remove && id === null;
    if (!clear && !cards.has(id)) throw failure(400, 'Неизвестная подсказка.');
    return enqueue(room, async () => {
      await restore(room);
      await sync(room, true);
      const previous = idsOf(room.latest);
      if (clear) return previous.length ? publish(room, []) : state(room);
      if (remove) return previous.includes(id) ? publish(room, previous.filter(hint => hint !== id)) : state(room);
      return previous.includes(id) ? state(room) : publish(room, [...previous, id]);
    });
  }

  return async function classroomApi(path, {method = 'GET', body, auth = false, key} = {}) {
    if (path === '/api/outline' && method === 'GET') return lessons();
    if (path === '/api/rooms' && method === 'POST') {
      const pair = await crypto.subtle.generateKey(curve, true, ['sign', 'verify']);
      const id = encode(await crypto.subtle.exportKey('raw', pair.publicKey));
      const secret = encode(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
      const room = await roomFor(id);
      room.signingKey = pair.privateKey;
      room.signedWith = secret;
      await publish(room, []);
      return {id, key: secret};
    }
    const route = /^\/api\/rooms\/([A-Za-z0-9_-]{87})(\/manage)?$/.exec(path);
    if (!route) throw failure(404, 'Занятие не найдено.');
    const room = await roomFor(route[1]);
    if (method === 'PUT' || route[2]) {
      if (!auth && !key) throw failure(403, 'Нужен ключ преподавателя.');
      await authorize(room, key ?? new URLSearchParams(location.hash.slice(1)).get('key'));
    }
    if (method === 'GET' && route[2]) {
      await sync(room);
      await renewIfNeeded(room);
      return lessons();
    }
    if (method === 'GET') {
      await sync(room);
      if (room.signingKey) await renewIfNeeded(room);
      return state(room);
    }
    if (method === 'PUT' && !route[2]) {
      return update(room, body);
    }
    throw failure(405, 'Неподдерживаемая операция.');
  };
})();
