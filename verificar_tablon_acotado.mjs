// Ensayo de solo lectura. Devuelve únicamente contadores y nunca imprime mensajes/IDs.
import { FirestoreStore } from './firestore-store.mjs';
import { COL, comprobarRaicesTablon } from './tablon.mjs';

async function paginas(store, opciones) {
  const out = [];
  let cursor;
  for (;;) {
    const rows = await store.list(COL, { ...opciones, cursor, limit: 500 });
    out.push(...rows);
    if (out.length > 20000) throw Object.assign(new Error(), {code:'incomplete_scan'});
    if (rows.length < 500) return out;
    cursor = rows.at(-1).id;
  }
}
try {
  const { FIRESTORE_PROJECT_ID:project, FIREBASE_API_KEY:key, GOOGLE_APPLICATION_CREDENTIALS:credentialsFile } = process.env;
  if (!project || !credentialsFile) throw Object.assign(new Error(), {code:'configuracion_no_explicita'});
  const store = new FirestoreStore({project,key,credentialsFile});
  const fields = ['id','hilo','es_raiz'];
  const todos = await paginas(store,{fields});
  const resultado = comprobarRaicesTablon(todos);
  const esperados = todos.filter(r=>r.data.es_raiz===true).map(r=>r.id);
  const recibidos = (await paginas(store,{eq:{es_raiz:true},fields})).map(r=>r.id);
  const raicesIguales = esperados.length===recibidos.length && esperados.every((id,i)=>id===recibidos[i]);
  // Comprueba que funciona el otro índice sin devolver ni imprimir ningún hilo real.
  await store.list(COL,{eq:{hilo:'__verificacion_sin_mensajes__'},fields,limit:1});
  const activar = resultado.incompatibles===0 && raicesIguales;
  console.log(JSON.stringify({...resultado,raicesIguales,activar,escrituras:0}));
  if (!activar) process.exitCode = 2;
} catch (error) {
  console.error(JSON.stringify({activar:false,escrituras:0,codigo:error.code||'fallo_verificacion'}));
  process.exitCode = 2;
}
