import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { crearAccesoPublico } from '../publico.mjs';
import { createApp } from '../server-v2.mjs';

const futuro = '2099-01-05';
const filas = [{ id: 'ev_1', data: { negocioId: 'bizSecreto', titulo: 'Concierto', city: 'Málaga', fechaLocal: futuro, verificationStatus: 'capturado', link: 'https://example.org/1', fuentes: [{ url: 'https://example.org/1', interno: 'x' }], createdBy: 'agente' } }];
const tienda = () => ({ llamadas: 0, async list() { this.llamadas++; return filas; } });

async function arrancar(manejador) {
  const s = createServer((req, res) => manejador(req, res)); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + s.address().port;
  const rpc = async (method, params) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); return { status: r.status, body: await r.json() }; };
  return { url, rpc, cerrar: () => s.close() };
}

test('sin clave: una sola herramienta, fichas sin campos internos y marcadas', async () => {
  const p = crearAccesoPublico(tienda(), { version: 'x' }), s = await arrancar(p.atender);
  try {
    assert.deepEqual((await s.rpc('tools/list', {})).body.result.tools.map(t => t.name), ['buscar_eventos_publicos']);
    const r = await s.rpc('tools/call', { name: 'buscar_eventos_publicos', arguments: { city: 'Málaga' } });
    const e = JSON.parse(r.body.result.content[0].text).eventos[0];
    assert.equal(e.estadoVerificacion, 'sin_verificar'); assert.ok(e.aviso);
    for (const campo of ['negocioId', 'fuentes', 'createdBy']) assert.equal(campo in e, false);
    const otra = await s.rpc('tools/call', { name: 'retirar_evento', arguments: {} });
    assert.ok(otra.body.error || otra.body.result.isError);
    assert.equal((await fetch(s.url)).status, 405);
  } finally { s.cerrar(); }
});
test('caché y topes de consultas', async () => {
  let t = Date.parse('2026-12-04T10:00:00Z'); const store = tienda();
  const p = crearAccesoPublico(store, { version: 'x', ahora: () => t, porMinuto: 2, porDia: 3 });
  await p.buscar({ city: 'A1' }); await p.buscar({ city: 'A1' }); assert.equal(store.llamadas, 1);
  await p.buscar({ city: 'A2' }); await assert.rejects(p.buscar({ city: 'A3' }), /limite/);
  await p.buscar({ city: 'A1' });
  t += 61000; await p.buscar({ city: 'A3' }); await assert.rejects(p.buscar({ city: 'A4' }), /limite/);
});
test('en el servidor: /publico/mcp solo existe si se activa y /mcp sigue exigiendo clave', async () => {
  for (const activo of [false, true]) {
    if (activo) process.env.AMALIA_PUBLICO_SIN_CLAVE = '1'; else delete process.env.AMALIA_PUBLICO_SIN_CLAVE;
    const app = createApp({ store: tienda(), editorial: { pausedNow: () => false } }, []);
    await new Promise(r => app.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + app.address().port;
    const post = ruta => fetch(base + ruta, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    assert.equal((await post('/publico/mcp')).status, activo ? 200 : 404);
    assert.equal((await post('/mcp')).status, 401);
    app.close();
  }
  delete process.env.AMALIA_PUBLICO_SIN_CLAVE;
});
