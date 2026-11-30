import test from 'node:test';
import assert from 'node:assert/strict';
import { EventService } from '../event-service.mjs';
import { escanearDuplicados, esRetirado } from '../dedup_amalia.mjs';

const P = { id: 'x', actions: ['read'], businesses: ['*'] };
const URL_F = 'https://espacioturina.example/actividad';
const base = { negocioId: 'b1', titulo: 'Concierto Barenboim-Said', city: 'Sevilla', lugar: 'Espacio Turina', fechaLocal: '2026-12-02', horaLocal: '19:00', fuentes: [{ url: URL_F }] };
const retirada = { id: 'ev_567cecc9e5ee07cce0a5fceeeafe11a5', data: { ...base, retirado: true, retiradoMotivo: 'prueba' }, updateTime: '1' };
const legacy = { id: 'ev_legacy', data: { ...base, estado: 'retirado' }, updateTime: '1' };
const viva = { id: 'ev_viva', data: { ...base }, updateTime: '1' };
class Store {
  constructor(docs) { this.docs = docs; }
  async get(c, id) { if (c === 'amalia_catalog_guard') return id === 'indice_urls' ? null : { id, data: { epoch: 1 }, updateTime: 'g1' }; return c === 'eventos' ? this.docs.find(d => d.id === id) || null : null; }
  async list(c, { cursor } = {}) { if (c !== 'eventos' || cursor) return []; return this.docs; }
}
const todos = r => [...r.coincidencias, ...r.informativas].map(x => x.eventId);

test('esRetirado reconoce retirado:true y estado legacy', () => {
  assert.equal(esRetirado(retirada.data), true); assert.equal(esRetirado(legacy.data), true); assert.equal(esRetirado(viva.data), false);
});
test('escanearDuplicados (admisión y writers externos) ignora fichas retiradas', () => {
  const r = escanearDuplicados(base, [retirada, legacy]);
  assert.equal(r.coincidencias.length, 0);
  assert.ok(escanearDuplicados(base, [retirada, viva]).coincidencias.some(c => c.eventId === 'ev_viva'));
});
test('buscar_duplicados_global no devuelve fichas retiradas pero sí las vivas', async () => {
  const q = { titulo: base.titulo, city: 'Sevilla', fechaLocal: '2026-12-02', horaLocal: '19:00', urls: [URL_F] };
  const r1 = await new EventService(new Store([retirada, legacy]), {}, { warm: false }).findDuplicates(q, P);
  assert.deepEqual(todos(r1), []); assert.equal(r1.exhaustivo, true);
  const r2 = await new EventService(new Store([retirada, viva]), {}, { warm: false }).findDuplicates(q, P);
  assert.deepEqual(todos(r2), ['ev_viva']);
});
