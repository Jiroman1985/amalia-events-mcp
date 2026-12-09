import test from 'node:test';
import assert from 'node:assert/strict';
import { publicar, listar, misPendientes, marcarLeido, resolver } from '../tablon.mjs';

// Almacén que anota cada lectura de tablon_agentes (filtro eq y campos) para comprobar que el modo acotado no recorre toda la colección.
class Store {
  constructor() { this.docs = new Map(); this.lecturas = []; this.n = 1; }
  async get(c, id) { const r = this.docs.get(c + '/' + id); return r ? { id, data: structuredClone(r.data), updateTime: r.updateTime } : null; }
  async list(c, { cursor, limit = 500, eq, fields } = {}) {
    if (c === 'tablon_agentes') this.lecturas.push({ eq: eq || null, fields: fields || null });
    return [...this.docs].filter(([k]) => k.startsWith(c + '/')).map(([k, r]) => ({ id: k.slice(c.length + 1), data: structuredClone(r.data), updateTime: r.updateTime }))
      .filter(r => Object.entries(eq || {}).every(([k, v]) => r.data[k] === v)).sort((a, b) => (a.id < b.id ? -1 : 1)).filter(r => !cursor || r.id > cursor).slice(0, limit);
  }
  async write(c, id, data, o = {}) {
    const k = c + '/' + id, cur = this.docs.get(k);
    if ((o.create && cur) || (!o.create && cur && o.updateTime !== cur.updateTime)) { const e = new Error('version_conflict'); e.code = 'version_conflict'; throw e; }
    this.docs.set(k, { data: structuredClone(data), updateTime: String(++this.n) }); return {};
  }
}
const P = (id, actions = ['read', 'board']) => ({ id, actions, businesses: ['*'] });
let reloj = 0; const now = () => new Date(Date.UTC(2026, 11, 9, 10, 0, reloj++)).toISOString();
const ahora = { now: () => '2026-12-09T10:30:00.000Z' };
const sinFiltro = s => s.lecturas.filter(l => !l.eq);

async function prepara() {
  const s = new Store(), autor = P('tablon-acot-autor'), conchi = P('conchi');
  const para = await publicar(s, { tipo: 'duda', asunto: 'Duda para Conchi', texto: 'x', destinatarios: ['conchi'] }, autor, { now });
  const resuelto = await publicar(s, { tipo: 'duda', asunto: 'Duda ya resuelta', texto: 'x', destinatarios: ['conchi'] }, autor, { now }); await resolver(s, { hilo: resuelto.id }, autor, { now });
  const ajeno = await publicar(s, { tipo: 'nota', asunto: 'Nota para Hark', texto: 'x', destinatarios: ['hark'] }, autor, { now });
  return { s, conchi, para, resuelto, ajeno };
}

test('tablón acotado: listar y marcar_leido de UN hilo solo leen ese hilo (filtro eq por hilo)', async () => {
  const { s, conchi, para } = await prepara();
  s.lecturas.length = 0;
  const v = await listar(s, { hilo: para.id }, conchi, { ...ahora, acotado: true }); assert.equal(v.mensajes.length, 1);
  assert.deepEqual(s.lecturas, [{ eq: { hilo: para.id }, fields: null }]);
  s.lecturas.length = 0;
  await marcarLeido(s, { hilo: para.id }, conchi, { ...ahora, acotado: true });
  assert.deepEqual(sinFiltro(s), []); assert.ok(s.lecturas.every(l => l.eq?.hilo === para.id));
});

test('tablón acotado: mis_pendientes lee las raíces con campos mínimos y solo los hilos abiertos dirigidos al agente', async () => {
  const { s, conchi, para, resuelto, ajeno } = await prepara();
  s.lecturas.length = 0;
  const r = await misPendientes(s, conchi, { ...ahora, acotado: true });
  assert.deepEqual(r.pendientes.map(p => p.hilo), [para.id]);
  assert.deepEqual(s.lecturas[0], { eq: { es_raiz: true }, fields: ['hilo', 'es_raiz', 'estado', 'tipo', 'destinatarios', 'agente'] });
  const hilosLeidos = s.lecturas.slice(1).map(l => l.eq.hilo); assert.deepEqual(hilosLeidos, [para.id], 'no se leen el hilo resuelto ni el dirigido a otro agente');
  assert.ok(!hilosLeidos.includes(resuelto.id) && !hilosLeidos.includes(ajeno.id)); assert.deepEqual(sinFiltro(s), []);
});

test('tablón acotado: el resultado es el mismo que sin acotar (y sin acotar sí recorre la colección entera)', async () => {
  const { s, conchi } = await prepara();
  s.lecturas.length = 0; const normal = await misPendientes(s, conchi, { ...ahora, acotado: false }); assert.ok(sinFiltro(s).length >= 1, 'sin acotar: lectura completa');
  const acot = await misPendientes(s, conchi, { ...ahora, acotado: true });
  assert.deepEqual(acot, normal);
  const l1 = await listar(s, { estado: 'abierto' }, conchi, { ...ahora, acotado: false }), l2 = await listar(s, { estado: 'abierto' }, conchi, { ...ahora, acotado: true });
  assert.deepEqual(l2.hilos.map(h => h.hilo), l1.hilos.map(h => h.hilo));
});

test('tablón acotado: se activa con AMALIA_TABLON_LECTURA_ACOTADA=1 y por defecto está desactivado', async () => {
  const { s, conchi, para } = await prepara(); const previo = process.env.AMALIA_TABLON_LECTURA_ACOTADA;
  try {
    delete process.env.AMALIA_TABLON_LECTURA_ACOTADA; s.lecturas.length = 0; await listar(s, { hilo: para.id }, conchi, ahora); assert.ok(sinFiltro(s).length >= 1, 'sin variable: lectura completa');
    process.env.AMALIA_TABLON_LECTURA_ACOTADA = '1'; s.lecturas.length = 0; await listar(s, { hilo: para.id }, conchi, ahora); assert.deepEqual(sinFiltro(s), [], 'con la variable: solo el hilo');
  } finally { if (previo === undefined) delete process.env.AMALIA_TABLON_LECTURA_ACOTADA; else process.env.AMALIA_TABLON_LECTURA_ACOTADA = previo; }
});
