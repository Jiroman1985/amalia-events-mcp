import test from 'node:test';
import assert from 'node:assert/strict';
import { buscarEventosPublicos, AVISO_SIN_VERIFICAR } from '../busqueda-publica.mjs';

const doc = (id, extra) => ({ id, data: { negocioId: 'bizA', titulo: 'T ' + id, city: 'Málaga', fechaLocal: '2026-12-05', link: 'https://example.org/' + id, verificationStatus: 'capturado', ...extra } });
const tienda = docs => ({ llamadas: 0, async list(_c, { city, cursor, limit }) { this.llamadas++; return docs.filter(d => d.data.city === city && (!cursor || d.id > cursor)).slice(0, limit); } });
const normal = { id: 'lector', actions: ['read_public'] }, poke = { id: 'poke', actions: ['read_public', 'read_unverified'] };
const base = { city: 'Málaga', limit: 50 }, opts = { hoy: '2026-12-04' };
const docs = [
  doc('a', { verificationStatus: 'verificado' }), doc('b'), doc('c', { verificationStatus: undefined, titulo: undefined, nombre: 'Antiguo', link: undefined, enlace_original: 'https://example.org/viejo' }),
  doc('d', { verificationStatus: 'cancelado' }), doc('e', { retirado: true }), doc('f', { prueba: true }), doc('g', { conflictos: ['hora'] }),
  doc('h', { fechaLocal: '2026-11-01' }), doc('i', { estado: 'cancelado' }), doc('j', { activa: false })
];

test('sin permiso solo salen los verificados y sin campos nuevos', async () => {
  const r = await buscarEventosPublicos(tienda(docs), base, normal, opts);
  assert.deepEqual(r.eventos.map(e => e.eventId), ['a']);
  assert.equal('verificado' in r.eventos[0], false);
  assert.equal('incluyeSinVerificar' in r, false);
});
test('el acceso con «*» no hereda los no verificados', async () => {
  const r = await buscarEventosPublicos(tienda(docs), base, { actions: ['*'] }, opts);
  assert.deepEqual(r.eventos.map(e => e.eventId), ['a']);
});
test('con read_unverified salen marcados; nunca cancelados, retirados, de prueba, en conflicto, pasados ni inactivos', async () => {
  const r = await buscarEventosPublicos(tienda(docs), base, poke, opts);
  assert.deepEqual(r.eventos.map(e => [e.eventId, e.estadoVerificacion]), [['a', 'verificado'], ['b', 'sin_verificar'], ['c', 'sin_verificar']]);
  assert.equal(r.eventos[0].aviso, undefined);
  assert.equal(r.eventos[1].aviso, AVISO_SIN_VERIFICAR);
  assert.equal(r.eventos[2].titulo, 'Antiguo');
  assert.equal(r.eventos[2].link, 'https://example.org/viejo');
  assert.equal(r.nextCursor, null);
});
test('recorre páginas internas y el cursor no pierde ni repite resultados', async () => {
  const muchos = Array.from({ length: 25 }, (_, n) => doc('x' + String(n).padStart(2, '0'), n % 5 ? { fechaLocal: '2026-11-01' } : {}));
  const s = tienda(muchos), vistos = [];
  let cursor;
  do {
    const r = await buscarEventosPublicos(s, { ...base, limit: 2, cursor }, poke, { ...opts, tamPagina: 4 });
    vistos.push(...r.eventos.map(e => e.eventId)); cursor = r.nextCursor;
  } while (cursor);
  assert.deepEqual(vistos, ['x00', 'x05', 'x10', 'x15', 'x20']);
});
test('al agotar el tope de páginas devuelve cursor para seguir', async () => {
  const muchos = Array.from({ length: 12 }, (_, n) => doc('y' + String(n).padStart(2, '0'), { fechaLocal: '2026-11-01' }));
  const r = await buscarEventosPublicos(tienda(muchos), base, poke, { ...opts, tamPagina: 4, maxPaginas: 2 });
  assert.equal(r.eventos.length, 0);
  assert.equal(r.nextCursor, 'y07');
});
