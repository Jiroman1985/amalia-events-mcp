import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../event-domain.mjs';
import { readSourceReaders } from '../sources-reader.mjs';
import { createApp } from '../server-v2.mjs';

const kevin = 'synthetic-only-kevin-token-for-tests';
const owner = 'synthetic-only-owner-token-for-tests';
const row = { id: 'fte_synthetic', data: {
  nombre_entidad: 'Agenda de prueba', provincia: 'Málaga', municipio: 'Málaga', estado: 'activa',
  url: 'https://example.org/eventos?session=no-mostrar', email: 'private@example.org',
  telefono: '123456789', notas: 'nota interna', motivo_bloqueo: { texto: 'motivo interno' },
  redes: { instagram: 'https://www.instagram.com/ejemplo/?token=no-mostrar', x: 'name@example.org', tiktok: '@ejemplo' },
} };
function overlay(t) {
  const d = mkdtempSync(join(tmpdir(), 'sources-test-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return join(d, 'access.json');
}
test('MCP real por HTTP: Kevin solo ve tres lecturas, sin contactos ni posibilidad de escribir', async t => {
  const path = overlay(t);
  let clock = 0, reads = 0, writes = 0;
  writeFileSync(path, JSON.stringify([{ id: 'sources-kevin', tokenHash: hash(kevin) }]));
  const readers = readSourceReaders(path, { now: () => clock, cacheMs: 3000 });
  const store = {
    async list(collection) { assert.equal(collection, 'registro_fuentes'); reads++; return [row]; },
    async write() { writes++; throw new Error('No debe escribir'); },
  };
  const app = createApp({ store }, [
    { id: 'owner-synthetic', actions: ['*'], businesses: ['*'], tokenHash: hash(owner) },
  ], { sourceReaders: readers }).listen(0, '127.0.0.1');
  t.after(() => app.close());
  await once(app, 'listening');
  async function rpc(token, method, params) {
    const res = await fetch('http://127.0.0.1:' + app.address().port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer '+token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc:'2.0', id:1, method, ...(params ? { params } : {}) }),
    });
    return { status:res.status, body:await res.json() };
  }
  assert.equal((await rpc('bad', 'tools/list')).status, 401);
  const ownTools = (await rpc(owner, 'tools/list')).body.result.tools;
  assert.ok(ownTools.some(x => x.name === 'registrar_fuente'));
  const kList = (await rpc(kevin, 'tools/list')).body.result.tools;
  assert.deepEqual(kList.map(x=>x.name).sort(), ['buscar_fuente','listar_fuentes_vencidas','resumen_fuentes']);
  assert.ok(kList.every(x=>x.annotations.readOnlyHint));

  const search = await rpc(kevin, 'tools/call', { name:'buscar_fuente', arguments:{ nombre:'Agenda' } });
  assert.equal(search.status, 200);
  const item = search.body.result.structuredContent.result.fuentes[0];
  assert.equal(item.nombre, row.data.nombre_entidad);
  assert.equal(item.url, 'https://example.org/eventos');
  assert.deepEqual(item.redes, { instagram:'https://www.instagram.com/ejemplo/', tiktok:'@ejemplo' });
  assert.doesNotMatch(JSON.stringify(search.body), /private@example|123456789|nota interna|no-mostrar|motivo interno/);

  const bad = await rpc(kevin, 'tools/call', { name:'registrar_fuente', arguments:{ canal:'web', url:'https://example.org/nueva' } });
  assert.ok(bad.body.error || bad.body.result?.isError);
  const other = await rpc(kevin, 'tools/call', { name:'buscar_eventos_publicos', arguments:{ city:'Málaga' } });
  assert.ok(other.body.error || other.body.result?.isError);
  assert.equal(writes, 0);
  assert.ok(reads > 0);
  writeFileSync(path, '[]');
  clock = 3100;
  assert.equal((await rpc(kevin, 'tools/list')).status, 401);
  assert.equal((await rpc(owner, 'tools/list')).status, 200);
});
test('la lista separada rechaza permisos añadidos, duplicados y configuraciones corruptas', t => {
  const path = overlay(t), tokenHash = hash(kevin);
  const open = readSourceReaders(path, { cacheMs: 0 });
  for (const data of [
    [{ id:'sources-kevin', tokenHash, actions:['*'] }],
    [{ id:'sources-kevin', tokenHash }, { id:'sources-other', tokenHash }],
    [{ id:'alfred', tokenHash }],
    [{ id:'sources-kevin', tokenHash:'no-es-huella' }],
  ]) {
    writeFileSync(path, JSON.stringify(data)); assert.deepEqual(open(), []);
  }
  writeFileSync(path, 'bad json'); assert.deepEqual(open(), []);
});

test('perfil de altas: puede registrar fuentes y usar admisión solo en el negocio asignado', async t => {
  const path = overlay(t);
  const business = 'catalogo-prueba';
  writeFileSync(path, JSON.stringify([{ id: 'sources-kevin', tokenHash: hash(kevin), profile: 'ingest', businesses: [business] }]));
  const readers = readSourceReaders(path);
  const writes = [], eventCalls = [];
  const store = {
    async list(collection) { assert.equal(collection, 'registro_fuentes'); return [row]; },
    async write(collection, id, data, opts) { writes.push({ collection,id,data,opts }); },
  };
  const events = {
    async prepareAdmission(input, actor) { eventCalls.push(['prepare',input,actor]); return { proposalHash: 'a'.repeat(64), evento:input, persistido:false }; },
    async admitCandidate(input, actor) { eventCalls.push(['admit',input,actor]); return { created:true,verificationStatus:'capturado' }; },
  };
  const app = createApp({ store, events }, [], { sourceReaders: readers }).listen(0,'127.0.0.1');
  t.after(() => app.close());
  await once(app,'listening');
  async function rpc(method, params) {
    const res = await fetch('http://127.0.0.1:' + app.address().port + '/mcp', {
      method:'POST', headers:{authorization:'Bearer '+kevin,accept:'application/json, text/event-stream','content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,...(params?{params}:{})}),
    });
    return res.json();
  }
  const tools=(await rpc('tools/list')).result.tools.map(x=>x.name).sort();
  assert.deepEqual(tools,['admitir_candidato','buscar_fuente','consultar_recibo_admision','listar_fuentes_vencidas','preparar_admision','registrar_fuente','resumen_fuentes','subir_imagen']);
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});
  const val=r=>r.result?.structuredContent?.result;
  const fail=r=>Boolean(r.error||r.result?.isError||val(r)?.success===false||val(r)?.error);
  const event={negocioId:business,titulo:'Actividad de ensayo',descripcion:'Prueba sin escribir en producción.'};
  for (const x of [{...event,negocioId:'otro-catalogo'},{...event,verificationStatus:'verificado'}]) assert.ok(fail(await call('preparar_admision',x)));
  for (const name of ['crear_evento','editar_evento','retirar_evento','actualizar_fuente','marcar_revisada','publicar_evento']) assert.ok(fail(await call(name,{})));
  assert.equal(eventCalls.length,0);
  assert.equal(writes.length,0);
  const p=val(await call('preparar_admision',event));
  assert.equal(p.persistido,false);
  const args={accion:'admit',proposalHash:p.proposalHash,evento:p.evento};
  assert.ok(fail(await call('admitir_candidato',{...args,evento:{...p.evento,negocioId:'otro-catalogo'}})));
  assert.equal(val(await call('admitir_candidato',args)).verificationStatus,'capturado');
  assert.equal(eventCalls.length,2);
  assert.deepEqual(eventCalls[1][2].businesses,[business]);
  assert.ok(!eventCalls[1][2].actions.includes('review'));
  const source={canal:'web',url:'https://example.net/agenda',nombreEntidad:'Fuente de ensayo',municipio:'Málaga',via:'Ensayo local'};
  assert.equal(val(await call('registrar_fuente',{...source,soloComprobar:true})).disponible,true);
  assert.equal(writes.length,0);
  assert.equal(val(await call('registrar_fuente',source)).registrada,true);
  assert.equal(writes.length,1);
  assert.equal(writes[0].data.estado,'descubierta');
  assert.equal(writes[0].data.creada_por_principal,'sources-kevin');
});

test('la credencial de altas no admite alcance global ni negocios vacíos', t => {
  const path = overlay(t);
  for(const businesses of [[],['*'],['catalogo-prueba','catalogo-prueba']]){
    writeFileSync(path,JSON.stringify([{id:'sources-kevin',tokenHash:hash(kevin),profile:'ingest',businesses}]));
    assert.deepEqual(readSourceReaders(path)(),[]);
  }
});

test('altas públicas: crea recintos con fuente, no duplica, no abre cuentas y no toca clientes', async t => {
  const path=overlay(t);
  writeFileSync(path,JSON.stringify([{id:'sources-kevin',tokenHash:hash(kevin),profile:'public_ingest'}]));
  const publicId='biz_'+ '1'.repeat(32), clientId='biz_'+ '2'.repeat(32);
  const recintos=new Map([
    [publicId,{id:publicId,data:{uid:publicId,nombre:'Centro Cultural',ciudad:'Málaga',origenRegistro:'mcp_scraping',estado:'activo',fuentesInformacion:{sitioWeb:'https://example.org/centro'}}}],
    [clientId,{id:clientId,data:{uid:clientId,nombre:'Cliente privado',ciudad:'Málaga',origenRegistro:'mcp_scraping',estado:'activo',email:'private@example.org',fuentesInformacion:{sitioWeb:'https://example.org/cliente'}}}],
  ]);
  let writes=0, eventsCalled=0;
  const store={
    async get(c,id){assert.equal(c,'negocios');return recintos.get(id)??null;},
    async list(c,{name}={}){assert.equal(c,'negocios');return [...recintos.values()].filter(r=>r.data.nombre===name);},
    async write(c,id,data,opt){assert.equal(c,'negocios');assert.equal(opt.create,true);assert.ok(!recintos.has(id));writes++;recintos.set(id,{id,data});},
  };
  const events={async prepareAdmission(i,p){eventsCalled++; assert.deepEqual(p.businesses,[i.negocioId]);assert.ok(!p.actions.includes('review'));return {admisible:true,persistido:false};}};
  const app=createApp({store,events},[],{sourceReaders:readSourceReaders(path)}).listen(0,'127.0.0.1');
  t.after(()=>app.close()); await once(app,'listening');
  async function rpc(method,params){
    const res=await fetch('http://127.0.0.1:'+app.address().port+'/mcp',{method:'POST',
      headers:{authorization:'Bearer '+kevin,accept:'application/json, text/event-stream','content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,...(params?{params}:{})})});
    return res.json();
  }
  const val=r=>r.result?.structuredContent?.result;
  const rejected=r=>Boolean(r.error||r.result?.isError||val(r)?.success===false||val(r)?.error);
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});
  const names=(await rpc('tools/list')).result.tools.map(x=>x.name);
  assert.ok(names.includes('registrar_recinto'));
  assert.ok(!names.includes('crear_negocio') && !names.includes('listar_negocios_lead') && !names.includes('editar_evento'));
  const empty=val(await call('buscar_recinto',{nombre:'Cliente privado',municipio:'Málaga'}));
  assert.deepEqual(empty.recintos,[]);
  const ev={negocioId:clientId,titulo:'Actividad de ensayo',descripcion:'Ejemplo de prueba.'};
  assert.ok(rejected(await call('preparar_admision',ev)));
  assert.equal(eventsCalled,0);
  assert.equal(val(await call('preparar_admision',{...ev,negocioId:publicId})).admisible,true);
  assert.equal(eventsCalled,1);
  const base={nombre:'Casa de la Cultura',municipio:'Málaga',provincia:'Málaga',fuente:'https://example.net/casa?token=omitido'};
  assert.ok(rejected(await call('registrar_recinto',{...base,fuente:'https://127.0.0.1/no'})));
  assert.ok(rejected(await call('registrar_recinto',{...base,provincia:'Inventada'})));
  assert.ok(rejected(await call('registrar_recinto',{...base,nombre:'Cliente privado'})));
  assert.equal(writes,0);
  assert.equal(val(await call('registrar_recinto',{...base,soloComprobar:true})).escrito,false);
  const created=val(await call('registrar_recinto',base));
  assert.equal(created.creado,true);
  assert.equal(created.cuentaFirebaseAuth,false);
  assert.equal(recintos.get(created.negocioId).data.fuentesInformacion.sitioWeb,'https://example.net/casa');
  assert.equal(val(await call('registrar_recinto',{...base,nombre:'CASA DE LA CULTURA'})).yaExistia,true);
  assert.equal(writes,1);
  assert.equal(val(await call('preparar_admision',{...ev,negocioId:created.negocioId})).admisible,true);
});
