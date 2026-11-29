import test from 'node:test';
import assert from 'node:assert/strict';
import { EventService } from '../event-service.mjs';

const P = { id: 'x', actions: ['read'], businesses: ['*'] };
const BUSCA = { titulo: 'Belén viviente', city: 'Torremolinos', fechaLocal: '2027-12-20' };
class Store {
  constructor(n) { this.docs = Array.from({ length: n }, (_, i) => ({ id: 'ev_' + String(i).padStart(5, '0'), data: { titulo: 'Relleno ' + i, city: 'C' + (i % 30), fechaLocal: '2027-01-10' }, updateTime: '1' })); this.guard = 'g1'; this.lecturas = 0; }
  async get(c, id) { return c === 'amalia_catalog_guard' ? (id === 'indice_urls' ? null : { id, data: {}, updateTime: this.guard }) : null; }
  async list(c, { cursor, limit = 500 } = {}) { if (c !== 'eventos') return []; const d = cursor ? this.docs.findIndex(r => r.id > cursor) : 0; const rows = d < 0 ? [] : this.docs.slice(d, d + limit); this.lecturas += rows.length; return rows; }
}
const svc = (s, o = {}) => new EventService(s, {}, { warm: false, ...o });

test('buscar_duplicados_global reutiliza el barrido en memoria mientras la guardia no cambie', async () => {
  const s = new Store(3000), e = svc(s);
  const a = await e.findDuplicates(BUSCA, P);
  assert.equal(a.estrategia, 'barrido'); assert.equal(a.exhaustivo, true); const tras1 = s.lecturas;
  const b = await e.findDuplicates(BUSCA, P);
  assert.equal(b.estrategia, 'cache'); assert.equal(b.exhaustivo, true); assert.equal(b.escaneados, 3000); assert.equal(s.lecturas, tras1);
});
test('si la guardia cambia (alta nueva) se vuelve a barrer y se ve el evento nuevo', async () => {
  const s = new Store(1200), e = svc(s);
  await e.findDuplicates(BUSCA, P);
  s.docs.push({ id: 'ev_zzz', data: { titulo: 'Belén viviente', city: 'Torremolinos', fechaLocal: '2027-12-20' }, updateTime: '2' }); s.guard = 'g2';
  const r = await e.findDuplicates(BUSCA, P);
  assert.equal(r.estrategia, 'barrido'); assert.ok([...r.coincidencias, ...r.informativas].some(x => x.eventId === 'ev_zzz'));
});
test('copia caducada o desactivada: barrido', async () => {
  const s = new Store(800), e = svc(s, { dupCacheMs: 0 });
  await e.findDuplicates(BUSCA, P);
  assert.equal((await e.findDuplicates(BUSCA, P)).estrategia, 'barrido');
});
