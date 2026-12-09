import test from 'node:test';
import assert from 'node:assert/strict';
import { EventService } from '../event-service.mjs';
import { DomainError, authorize } from '../event-domain.mjs';
import { claveSesion, clavesDeEvento, normalizarUrl, recintoClave } from '../clave-sesion.mjs';

const yieldNow = () => new Promise(r => setImmediate(r));
class MemoryStore {
  constructor() { this.rows = new Map([['negocios/b', { data: { nombre: 'N' }, updateTime: '1' }], ['amalia_catalog_guard/eventos', { data: { epoch: 1 }, updateTime: 'g1' }]]); this.seq = 1; this.fullScans = 0; }
  async get(c, id) { await yieldNow(); const r = this.rows.get(c + '/' + id); return r ? { id, ...structuredClone(r) } : null; }
  async list(c, o = {}) {
    await yieldNow(); if (c === 'eventos') this.fullScans++;
    return [...this.rows].filter(([k]) => k.startsWith(c + '/')).map(([k, r]) => ({ id: k.slice(c.length + 1), ...structuredClone(r) }))
      .filter(r => Object.entries(o.eq || {}).every(([k, v]) => String(r.data[k]) === String(v))).filter(r => !o.estado || r.data.estado === o.estado).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, o.limit || 500);
  }
  async listAll(c) { this.fullScans++; return this.list(c); }
  async write(c, id, data, o = {}) {
    await yieldNow(); // a partir de aquí todo es síncrono: el commit es atómico, como en Firestore
    const key = c + '/' + id, cur = this.rows.get(key);
    if ((o.create && cur) || (!o.create && cur && o.updateTime !== cur.updateTime)) throw new DomainError('version_conflict');
    for (const k of o.claves?.crear || []) if (this.rows.has('sesiones_clave/' + k.id)) throw new DomainError('version_conflict');
    for (const k of o.claves?.actualizar || []) { const r = this.rows.get('sesiones_clave/' + k.id); if (!r || r.updateTime !== k.updateTime) throw new DomainError('version_conflict'); }
    if (o.reserve) { const r = this.rows.get('amalia_event_reservations/' + o.reserve.id); if (o.reserve.updateTime ? (!r || r.updateTime !== o.reserve.updateTime) : !!r) throw new DomainError('version_conflict'); }
    if (o.moveReserve) {
      this.huboBorrado = this.huboBorrado || false;
      if (o.moveReserve.fromRow) { const r = this.rows.get('amalia_event_reservations/' + o.moveReserve.from); if (!r || r.updateTime !== o.moveReserve.fromRow.updateTime) throw new DomainError('version_conflict'); }
      const t = this.rows.get('amalia_event_reservations/' + o.moveReserve.to.id); if (o.moveReserve.to.updateTime ? (!t || t.updateTime !== o.moveReserve.to.updateTime) : !!t) throw new DomainError('version_conflict');
    }
    const next = o.updateFields && cur ? { ...cur.data, ...data } : structuredClone(data);
    this.rows.set(key, { data: next, updateTime: 'u' + (++this.seq) });
    if (o.request) this.rows.set('amalia_event_requests/' + o.request.id, { data: o.request.data, updateTime: 'u' + this.seq });
    if (o.reserve) this.rows.set('amalia_event_reservations/' + o.reserve.id, { data: { ...o.reserve.data, estado: 'activa' }, updateTime: 'u' + this.seq });
    if (o.moveReserve) {
      if (o.moveReserve.fromRow) this.rows.set('amalia_event_reservations/' + o.moveReserve.from, { data: { ...o.moveReserve.fromRow.data, estado: 'liberada', eventId: null }, updateTime: 'u' + this.seq });
      this.rows.set('amalia_event_reservations/' + o.moveReserve.to.id, { data: { ...o.moveReserve.to.data, estado: 'activa' }, updateTime: 'u' + this.seq });
    }
    for (const k of o.claves?.crear || []) this.rows.set('sesiones_clave/' + k.id, { data: structuredClone(k.data), updateTime: 'u' + this.seq });
    for (const k of o.claves?.actualizar || []) this.rows.set('sesiones_clave/' + k.id, { data: structuredClone(k.data), updateTime: 'u' + this.seq });
    if (c === 'eventos') this.rows.set('amalia_catalog_guard/eventos', { data: { epoch: this.seq }, updateTime: 'g' + this.seq });
    return { id, updateTime: 'u' + this.seq };
  }
  async writeMany(items, o = {}) {
    await yieldNow(); this.writeManyCalls = (this.writeManyCalls || 0) + 1;
    for (const it of items) { const cur = this.rows.get('eventos/' + it.key); if (!cur || cur.updateTime !== it.updateTime) throw new DomainError('version_conflict'); }
    for (const k of o.claves?.crear || []) if (this.rows.has('sesiones_clave/' + k.id)) throw new DomainError('version_conflict');
    for (const k of o.claves?.actualizar || []) { const r = this.rows.get('sesiones_clave/' + k.id); if (!r || r.updateTime !== k.updateTime) throw new DomainError('version_conflict'); }
    if (this.fallarSegundaEscritura) throw new DomainError('firestore_http_403');
    this.seq++;
    for (const it of items) this.rows.set('eventos/' + it.key, { data: { ...this.rows.get('eventos/' + it.key).data, ...structuredClone(it.data) }, updateTime: 'u' + this.seq });
    for (const k of o.claves?.crear || []) this.rows.set('sesiones_clave/' + k.id, { data: structuredClone(k.data), updateTime: 'u' + this.seq });
    for (const k of o.claves?.actualizar || []) this.rows.set('sesiones_clave/' + k.id, { data: structuredClone(k.data), updateTime: 'u' + this.seq });
    this.rows.set('amalia_catalog_guard/eventos', { data: { epoch: this.seq }, updateTime: 'g' + this.seq });
    return {};
  }
  async revisions() { return []; }
  clavesTodas() { return [...this.rows].filter(([k]) => k.startsWith('sesiones_clave/')).map(([id, r]) => ({ id: id.slice(15), ...r.data })); }
  claves() { return [...this.rows].filter(([k]) => k.startsWith('sesiones_clave/')).map(([, r]) => r.data).filter(d => d.estado !== 'liberada'); }
  eventos() { return [...this.rows].filter(([k]) => k.startsWith('eventos/')).map(([k, r]) => ({ id: k.slice(8), data: r.data })); }
}
import { escanearDuplicados } from '../dedup_amalia.mjs';
import { readPublicVenueScope, guardedIngestHandler, PUBLIC_INGEST_ACTION } from '../sources-reader.mjs';
import { conIdentidad } from '../identidad.mjs';

// Almacén de pruebas con la precondición de guardia del commit real (Firestore: currentDocument.updateTime sobre amalia_catalog_guard/eventos).
class GuardStore extends MemoryStore {
  async write(c, id, data, o = {}) {
    if (c === 'eventos' && o.guard?.updateTime) { const g = this.rows.get('amalia_catalog_guard/eventos'); if (!g || g.updateTime !== o.guard.updateTime) throw new DomainError('version_conflict'); }
    return super.write(c, id, data, o);
  }
}
const alfred = { id: 'alfred', actions: ['*'], businesses: ['*'], agente: 'alfred' };
const mk = (opts = {}) => { const store = new GuardStore(); return { store, ev: new EventService(store, { get() { throw Error('sin imagen'); } }, { warm: false, claves: 'sombra', ...opts }) }; };
let n = 0;
const URL_V = 'https://www.visitelche.com/lo-que-no-te-puedes-perder-en-elche-en-navidad/';
const belen = (o = {}) => ({ negocioId: 'b', titulo: 'Belén Viviente de Elche', descripcion: 'Belén viviente en el Hort del Xocolater de Elche.', city: 'Elche', provincia: 'Alicante', lugar: 'Hort del Xocolater', fechaLocal: '2099-12-26', horaLocal: '11:00', timeZone: 'Europe/Madrid', fuentes: [{ url: URL_V, checkedAt: '2026-12-09T13:00:00.000Z' }], prueba: false, requestId: 'req-' + (++n), ...o });
const alta = async (ev, input, p = alfred) => { const pr = await ev.prepareAdmission(input, p); return ev.admitCandidate({ accion: 'admit', proposalHash: pr.proposalHash, evento: input }, p); };
const codigo = async fn => { try { await fn(); return null; } catch (e) { return e instanceof DomainError ? e.code : 'otro:' + e.message; } };
const foto = store => JSON.stringify([...store.rows].map(([k, r]) => [k, r.updateTime]).sort());
const sesion = c => (c.coincidencias || []).find(x => x.motivos.includes('misma_clave_fuerte'));

test('REPRODUCCIÓN (comportamiento anterior): título decorado → filtro principal admisible:true y claves «bloquea» por misma_clave_fuerte', async () => {
  const { ev } = mk({ claveFuerteBloquea: false });
  const a = await alta(ev, belen());
  for (const titulo of ['Belén Viviente de Elche 2026', 'Belén Viviente de Elche en el Hort del Xocolater']) {
    const p = await ev.prepareAdmission(belen({ titulo }), alfred);
    assert.equal(p.admisible, true, titulo); assert.deepEqual(p.coincidencias, []);
    assert.ok(p.informativas.some(i => i.eventId === a.eventId && i.motivos.includes('posible_duplicado')), 'el filtro principal solo lo ve como informativa');
    assert.equal(p.clavesSombra.decision, 'bloquea'); assert.ok(p.clavesSombra.coincidencias.some(c => c.eventId === a.eventId && c.motivos.includes('misma_clave_fuerte') && c.confianza === 'exacta'));
  }
});

test('duplicado exacto detectado solo por la clave fuerte: preparar devuelve admisible:false y explica el conflicto', async () => {
  const { ev } = mk();
  const a = await alta(ev, belen());
  for (const titulo of ['Belén Viviente de Elche 2026', 'Belén Viviente de Elche en el Hort del Xocolater']) {
    const p = await ev.prepareAdmission(belen({ titulo }), alfred);
    assert.equal(p.admisible, false, titulo);
    const c = sesion(p); assert.ok(c, 'coincidencia por clave fuerte'); assert.equal(c.eventId, a.eventId); assert.equal(c.confianza, 'exacta');
    assert.match(c.explicacion, /Misma sesión/); assert.match(p.ayuda, /clave fuerte/);
  }
});

test('duplicado detectado por el filtro principal: sigue bloqueando y el motivo de clave se suma sin duplicar la coincidencia', async () => {
  const { ev } = mk();
  const a = await alta(ev, belen());
  const p = await ev.prepareAdmission(belen({ fuentes: [{ url: 'https://otra-fuente.example.org/belen', checkedAt: '2026-12-09T13:00:00.000Z' }] }), alfred);
  assert.equal(p.admisible, false); const delA = p.coincidencias.filter(c => c.eventId === a.eventId);
  assert.equal(delA.length, 1); assert.ok(delA[0].motivos.includes('duplicado_sesion') && delA[0].motivos.includes('misma_clave_fuerte'));
});

test('admitir vuelve a comprobarlo: un hash preparado ANTES del cambio no elude el rechazo, y no se escribe nada', async () => {
  const { store, ev } = mk();
  const a = await alta(ev, belen());
  const input = belen({ titulo: 'Belén Viviente de Elche 2026' });
  const viejo = new EventService(store, { get() { throw Error('x'); } }, { warm: false, claves: 'sombra', claveFuerteBloquea: false });
  const pViejo = await viejo.prepareAdmission(input, alfred); assert.equal(pViejo.admisible, true, 'el comportamiento anterior lo dejaba pasar');
  const antes = foto(store);
  const err = await ev.admitCandidate({ accion: 'admit', proposalHash: pViejo.proposalHash, evento: input }, alfred).then(() => null, e => e);
  assert.equal(err?.code, 'duplicate_event_conflict'); assert.equal(err.details.estado, 'review_required');
  assert.ok(err.details.coincidencias.some(c => c.eventId === a.eventId && c.motivos.includes('misma_clave_fuerte')));
  assert.equal(foto(store), antes, 'ni ficha, ni reserva, ni clave, ni recibo nuevos');
  assert.equal(store.eventos().length, 1);
  const rec = await ev.registryAdmissionReceipt({ negocioId: 'b', requestId: input.requestId }, alfred);
  assert.equal(rec.estado, 'review_required', 'el recibo del rechazo lo dice; no apunta a ninguna ficha nueva'); assert.ok(!rec.evento);
});

test('dos funciones legítimas de la misma obra (otra hora, otro día, otro recinto): la clave fuerte no las bloquea', async () => {
  const { store, ev } = mk();
  await alta(ev, belen());
  // Misma página, mismo título, otra hora / otro recinto: la clave fuerte es distinta (el único bloqueo que queda es la regla url_titulo, anterior a este cambio)
  for (const cambio of [{ horaLocal: '13:00' }, { fechaLocal: '2099-12-27' }, { lugar: 'Huerto del Cura' }]) {
    const p = await ev.prepareAdmission(belen(cambio), alfred);
    assert.equal(sesion(p), undefined, JSON.stringify(cambio) + ': sin misma_clave_fuerte');
    assert.ok(p.coincidencias.every(c => c.motivos.includes('url_titulo') && !c.motivos.includes('duplicado_sesion')), JSON.stringify(cambio) + ': solo la regla url_titulo, no una duplicada de sesión: ' + JSON.stringify(p.coincidencias.map(c => c.motivos)));
  }
  // Otra función con su propia página o a más de un día: se admite
  const b = await alta(ev, belen({ horaLocal: '13:00', fuentes: [{ url: 'https://www.visitelche.com/pase-de-las-13h/', checkedAt: '2026-12-09T13:00:00.000Z' }] }));
  const c = await alta(ev, belen({ fechaLocal: '2099-12-29' }));
  assert.equal(b.created, true); assert.equal(c.created, true); assert.equal(store.eventos().length, 3);
});

test('evento nuevo: una única ficha y un recibo consultable con el mismo requestId; el reintento devuelve el recibo original', async () => {
  const { store, ev } = mk();
  const input = belen({ titulo: 'Concierto de Navidad del Coro', lugar: 'Basílica de Santa María', horaLocal: '20:00', fuentes: [{ url: 'https://www.visitelche.com/coro/', checkedAt: '2026-12-09T13:00:00.000Z' }] });
  const p = await ev.prepareAdmission(input, alfred); assert.equal(p.admisible, true); assert.deepEqual(p.coincidencias, []);
  const r = await ev.admitCandidate({ accion: 'admit', proposalHash: p.proposalHash, evento: input }, alfred); assert.equal(r.created, true);
  assert.equal(store.eventos().length, 1);
  const rec = await ev.registryAdmissionReceipt({ negocioId: 'b', requestId: input.requestId }, alfred); assert.equal(rec.estado, 'guardado'); assert.equal(rec.eventId, r.eventId);
  const otra = await ev.admitCandidate({ accion: 'admit', proposalHash: p.proposalHash, evento: input }, alfred);
  assert.equal(otra.created, false); assert.equal(otra.alreadyCreated, true); assert.equal(otra.eventId, r.eventId); assert.equal(store.eventos().length, 1, 'sin segunda ficha');
});

test('reintento idempotente: la propia ficha no se bloquea a sí misma y se devuelve el recibo original', async () => {
  const { store, ev } = mk();
  const input = belen(); const r = await alta(ev, input);
  const p2 = await ev.prepareAdmission(input, alfred);
  assert.ok(p2.coincidencias.every(c => !c.motivos.includes('misma_clave_fuerte')), 'nunca clave fuerte contra sí misma');
  const otra = await ev.admitCandidate({ accion: 'admit', proposalHash: p2.proposalHash, evento: input }, alfred);
  assert.equal(otra.alreadyCreated, true); assert.equal(otra.eventId, r.eventId); assert.equal(store.eventos().length, 1);
});

test('altas concurrentes para la misma sesión: solo entra una ficha y el resto se rechaza sin escribir', async () => {
  const { store, ev } = mk();
  const titulos = ['Belén Viviente de Elche', 'Belén Viviente de Elche 2026', 'Belén Viviente de Elche en el Hort del Xocolater', 'El Belén Viviente de Elche', 'Belén Viviente de Elche (Navidad)'];
  const inputs = titulos.map((t, i) => belen({ titulo: t, requestId: 'conc-' + i, fuentes: [{ url: 'https://fuente' + i + '.example.org/belen', checkedAt: '2026-12-09T13:00:00.000Z' }] }));
  const prep = await Promise.all(inputs.map(i => ev.prepareAdmission(i, alfred)));
  assert.ok(prep.every(p => p.admisible), 'catálogo vacío: la carrera es real');
  const res = await Promise.allSettled(inputs.map((i, k) => ev.admitCandidate({ accion: 'admit', proposalHash: prep[k].proposalHash, evento: i }, alfred)));
  assert.equal(res.filter(r => r.status === 'fulfilled' && r.value.created === true).length, 1);
  for (const r of res.filter(r => r.status === 'rejected')) assert.ok(['duplicate_event_conflict', 'admission_contended'].includes(r.reason.code), r.reason.code);
  assert.equal(store.eventos().length, 1);
});

test('si la comprobación de claves no puede ejecutarse, preparar y admitir rechazan sin escribir (dedup_check_unavailable)', async () => {
  const { store, ev } = mk();
  await alta(ev, belen());
  const lista = store.list.bind(store);
  store.list = async (c, o) => { if (c === 'sesiones_clave') throw new DomainError('firestore_http_503'); return lista(c, o); };
  const antes = foto(store);
  assert.equal(await codigo(() => ev.prepareAdmission(belen({ titulo: 'Belén Viviente de Elche 2026' }), alfred)), 'dedup_check_unavailable');
  assert.equal(await codigo(() => ev.admitCandidate({ accion: 'admit', proposalHash: 'a'.repeat(64), evento: belen({ titulo: 'Belén 2026' }) }, alfred)), 'dedup_check_unavailable');
  assert.equal(foto(store), antes);
});

test('ficha con periodo frente a sesión suelta NO se convierte en bloqueo por clave fuerte (queda en cola/aviso)', async () => {
  const { ev } = mk();
  const periodo = await alta(ev, belen({ titulo: 'Belén Viviente de Elche', fechaLocal: '2099-12-24', fechaFinLocal: '2099-12-27' }));
  const p = await ev.prepareAdmission(belen({ titulo: 'Belén Viviente de Elche 2026', fechaLocal: '2099-12-26' }), alfred);
  assert.equal(sesion(p), undefined, 'sin motivo misma_clave_fuerte'); assert.equal(p.clavesSombra.decision, 'cola'); assert.ok(periodo.eventId);
});

test('regresión «Copiar»: recinto complejo + título decorado sigue marcándose como posible duplicado dudoso (no exacto)', () => {
  const cand = { negocioId: 'b', titulo: 'Danza urbana', city: 'Salamanca', lugar: 'Universidad de Salamanca', fechaLocal: '2099-03-03', horaLocal: '19:00', fuentes: [{ url: 'https://a.example.org/x' }] };
  const fila = { id: 'ev_x', data: { titulo: 'Danza urbana: Concierto en Universidad de Salamanca', city: 'Salamanca', lugar: 'Aula Magna Universidad de Salamanca', fechaLocal: '2099-03-03', horaLocal: '19:00', fuentes: [{ url: 'https://b.example.org/y' }] } };
  const r = escanearDuplicados(cand, [fila]);
  const c = r.coincidencias.find(x => x.eventId === 'ev_x'); assert.ok(c); assert.ok(c.motivos.includes('posible_duplicado_recinto_complejo')); assert.equal(c.confianza, 'dudosa');
});

test('perfiles públicos (Ava, Poke, Kevin): la detección no depende de admit_test; prueba:true sigue prohibida; sin recinto público autorizado no hay escritura', async () => {
  const { store, ev } = mk();
  const VEN = 'biz_' + 'a'.repeat(32), OTRO = 'biz_' + 'b'.repeat(32);
  store.rows.set('negocios/' + VEN, { data: { uid: VEN, nombre: 'Hort del Xocolater', ciudad: 'Elche', provincia: 'Alicante', estado: 'activo', origenRegistro: 'mcp_scraping', claseRegistro: 'recinto_publico_amalia', email: '', fuentesInformacion: { sitioWeb: 'https://www.visitelche.com/hort/' } }, updateTime: '1' });
  store.rows.set('negocios/' + OTRO, { data: { uid: OTRO, nombre: 'Negocio con cuenta', ciudad: 'Elche', estado: 'activo', origenRegistro: 'crm', email: 'x@y.es', fuentesInformacion: { sitioWeb: 'https://www.visitelche.com/otro/' } }, updateTime: '1' });
  const perfil = id => ({ id, actions: [PUBLIC_INGEST_ACTION, 'register_source'], businesses: [] });
  const llama = async (p, nombre, input) => { const actor = await readPublicVenueScope(store, nombre === 'admitir_candidato' ? input.evento.negocioId : input.negocioId, p); return guardedIngestHandler(nombre, arg => nombre === 'admitir_candidato' ? ev.admitCandidate(arg, actor) : ev.prepareAdmission(arg, actor), actor)(input); };
  const base = o => belen({ negocioId: VEN, ...o });
  const ava = perfil('sources-ava'), poke = perfil('sources-poke'), kevin = perfil('sources-kevin');
  const inputAva = base({ requestId: 'ava-1' }), pAva = await llama(ava, 'preparar_admision', inputAva); assert.equal(pAva.admisible, true);
  const rAva = await llama(ava, 'admitir_candidato', { accion: 'admit', proposalHash: pAva.proposalHash, evento: inputAva }); assert.equal(rAva.created, true);
  for (const p of [ava, poke, kevin]) {
    const dup = await llama(p, 'preparar_admision', base({ titulo: 'Belén Viviente de Elche 2026', requestId: 'dup-' + p.id })); assert.equal(dup.admisible, false, p.id); assert.ok(sesion(dup), p.id);
    assert.equal(await codigo(() => llama(p, 'admitir_candidato', { accion: 'admit', proposalHash: dup.proposalHash, evento: base({ titulo: 'Belén Viviente de Elche 2026', requestId: 'dup-' + p.id }) })), 'duplicate_event_conflict');
    assert.equal(await codigo(() => llama(p, 'preparar_admision', base({ prueba: true }))), 'forbidden', 'admit_test solo para fichas de prueba');
    assert.equal(await codigo(() => llama(p, 'preparar_admision', { ...base({}), negocioId: undefined })), 'business_forbidden');
    assert.equal(await codigo(() => llama(p, 'preparar_admision', base({ negocioId: OTRO }))), 'business_forbidden', 'negocio que no es recinto público');
  }
  assert.equal(store.eventos().length, 1, 'solo la ficha legítima de Ava');
  const legado = conIdentidad({ id: 'poke', actions: ['read_public', 'read_unverified'], businesses: [] });
  assert.equal(await codigo(() => ev.prepareAdmission(base({}), legado)), 'forbidden', 'el principal heredado «poke» no escribe');
});
