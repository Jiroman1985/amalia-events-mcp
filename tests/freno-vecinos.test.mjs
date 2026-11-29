import test from 'node:test';
import assert from 'node:assert/strict';
import { authorize } from '../event-domain.mjs';
import { aplicarFreno, frenoGasto } from '../freno.mjs';
import { vecinosIndexados } from '../vecinos_dedup.mjs';
import { escanearDuplicados } from '../dedup_amalia.mjs';

const P = { id: 'x', actions: ['*'], businesses: ['*'] };
test('freno activo: bloquea escrituras y deja leer', () => {
  aplicarFreno({ data: { soloLectura: true, motivo: 'presupuesto' } });
  assert.throws(() => authorize(P, null, 'create'), e => e.code === 'freno_gasto');
  assert.doesNotThrow(() => authorize(P, null, 'read'));
  aplicarFreno(null); assert.equal(frenoGasto.activo, false);
  assert.doesNotThrow(() => authorize(P, null, 'create'));
});

class Store {
  constructor(n, marca = true) { this.marca = marca; this.lecturas = 0; this.docs = Array.from({ length: n }, (_, i) => ({ id: 'ev_' + String(i).padStart(5, '0'), data: { titulo: 'Relleno ' + i, city: 'Málaga', fechaLocal: '2027-01-' + String(1 + (i % 28)).padStart(2, '0') } })); }
  async get(c, id) { if (c === 'amalia_catalog_guard') return id === 'indice_urls' ? (this.marca ? { id, data: { completo: true } } : null) : { id, data: {} }; const d = this.docs.find(x => x.id === id); this.lecturas += d ? 1 : 0; return d || null; }
  async list(c, { eq, contiene, cursor, limit = 500 } = {}) { let rows = this.docs.filter(d => Object.entries(eq || {}).every(([k, v]) => d.data[k] === v) && Object.entries(contiene || {}).every(([k, v]) => (d.data[k] || []).includes(v))); if (cursor) rows = rows.filter(r => r.id > cursor); rows = rows.slice(0, limit); this.lecturas += rows.length; return rows; }
  async queryRango() { return []; }
}
test('vecinosIndexados lee solo la fecha del candidato y encuentra el duplicado', async () => {
  const s = new Store(2800);
  s.docs.push({ id: 'ev_dup', data: { titulo: 'Belén viviente', city: 'Málaga', fechaLocal: '2027-01-05', lugar: 'Plaza' } });
  const cand = { negocioId: 'n', titulo: 'Belén viviente', city: 'Málaga', fechaLocal: '2027-01-05', lugar: 'Plaza', fuentes: [{ url: 'https://x.es/a' }] };
  const { docs } = await vecinosIndexados(s, cand);
  assert.ok(s.lecturas < 200, 'lecturas ' + s.lecturas);
  const r = escanearDuplicados(cand, docs);
  assert.ok([...r.coincidencias, ...(r.informativas || [])].some(x => x.eventId === 'ev_dup'));
});
test('sin marca de índice: fail-closed', async () => {
  await assert.rejects(vecinosIndexados(new Store(10, false), { fechaLocal: '2027-01-05' }), e => e.code === 'indice_incompleto');
});
