import test from 'node:test';
import assert from 'node:assert/strict';
import { FirestoreStore } from '../firestore-store.mjs';
test('Google FAILED_PRECONDITION maps to version conflict even when HTTP is 400',async()=>{const store=new FirestoreStore({project:'fixture',fetchImpl:async()=>new Response(JSON.stringify({error:{status:'FAILED_PRECONDITION'}}),{status:400})});await assert.rejects(store.write('eventos','event1',{version:2},{updateTime:'old'}),/version_conflict/);});
test('atomic commit binds event, audit and idempotency record with preconditions',async()=>{let body;const store=new FirestoreStore({project:'fixture',fetchImpl:async(_url,options)=>{body=JSON.parse(options.body);return new Response(JSON.stringify({writeResults:[{updateTime:'new'}]}),{status:200});}});await store.write('eventos','event1',{version:1},{create:true,guard:{updateTime:'guard-v',epoch:0},audit:{actor:'fixture'},request:{id:'request1',data:{eventId:'event1'}}});assert.equal(body.writes.length,4);for(const w of body.writes.slice(0,3))assert.deepEqual(w.currentDocument,{exists:false});assert.deepEqual(body.writes[3].currentDocument,{updateTime:'guard-v'});});
test('updates mask only canonical fields and quote legacy hyphenated field names',async()=>{let body;const store=new FirestoreStore({project:'fixture',fetchImpl:async(_u,o)=>{body=JSON.parse(o.body);return new Response(JSON.stringify({writeResults:[{updateTime:'new'}]}));}});await store.write('eventos','e',{version:2,'public-transport':'Bus'},{updateTime:'old',updateFields:['version','public-transport']});assert.deepEqual(body.writes[0].updateMask.fieldPaths,['version','`public-transport`']);});

test('tablón: consulta por raíz con booleano REST y por hilo con cursor exclusivo', async () => {
  const calls = [];
  const store = new FirestoreStore({project:'fixture',fetchImpl:async(_url,options)=>{
    calls.push(JSON.parse(options.body).structuredQuery);
    return new Response('[]');
  }});
  await store.list('tablon_agentes',{eq:{es_raiz:true},fields:['hilo','estado']});
  await store.list('tablon_agentes',{eq:{hilo:'raiz'},cursor:'ultimo'});
  assert.deepEqual(calls[0].where.fieldFilter.value,{booleanValue:true});
  assert.deepEqual(calls[0].select.fields,[{fieldPath:'hilo'},{fieldPath:'estado'}]);
  assert.deepEqual(calls[1].where.fieldFilter.value,{stringValue:'raiz'});
  assert.equal(calls[1].startAt.before,false);
  assert.match(calls[1].startAt.values[0].referenceValue,/tablon_agentes\/ultimo$/);
});
