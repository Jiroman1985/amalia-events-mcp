// vecinos_dedup.mjs — Universo REDUCIDO para la dedup de writers externos (alta web, backfills, guardia).
// Misma ruta indexada que buscar_duplicados_global del MCP (v2.26.0): en vez de leer el catálogo entero
// (~10.000+ lecturas por llamada) se leen solo los documentos que las reglas pueden señalar:
//   misma fecha efectiva (fechaLocal, fecha_inicio, dateTime), misma URL (link, enlace_original, urlsFuente),
//   mismo sourceId (sourceIdsFuente) y misma sesión (sesionId).
// Requisito (fail-closed): la marca amalia_catalog_guard/indice_urls.completo === true que deja
// rellenar_urls_fuente.mjs. Sin ella se lanza `indice_incompleto` y el llamador debe usar el barrido
// completo o, mejor, dar de alta por el MCP (`admitir`), que ya trae caché e índice.
//
// Uso:
//   const {docs, consultas} = await vecinosIndexados(store, candidato);
//   const r = escanearDuplicados(candidato, docs, {reservas});
// Pasa en idsExtra los eventId de las reservas de origen del candidato y de identidadesCalculadas(candidato).
// `store` es un FirestoreStore (o cualquier objeto con get/list/queryRango con la misma firma).
import { CAMPOS_DUPLICADOS } from './event-service.mjs';

export class IndiceIncompleto extends Error { constructor(){super('indice_incompleto');this.code='indice_incompleto';} }

export async function vecinosIndexados(store,candidato,{campos=CAMPOS_DUPLICADOS,idsExtra=[]}={}) {
 const fecha=candidato?.fechaLocal;
 if(!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha||'')))throw new Error('candidato_sin_fecha');
 if(typeof store.queryRango!=='function')throw new IndiceIncompleto();
 const marca=await store.get('amalia_catalog_guard','indice_urls').catch(()=>null);
 if(marca?.data?.completo!==true)throw new IndiceIncompleto();
 const urls=[...new Set([...(candidato.fuentes||[]).map(f=>f?.url),candidato.link,candidato.enlace_original].filter(Boolean))];
 const sourceIds=[...new Set((candidato.fuentes||[]).map(f=>f?.sourceId).filter(Boolean))];
 const vistos=new Map(),consultas=[];
 const anotar=(consulta,rows)=>{consultas.push({consulta,documentos:rows.length});for(const r of rows)if(!vistos.has(r.id))vistos.set(r.id,r);};
 const todas=async(consulta,filtro)=>{const out=[];let cursor=null;for(;;){const page=await store.list('eventos',{...filtro,cursor,limit:500,fields:campos});out.push(...page);if(page.length<500)break;cursor=page.at(-1).id;}anotar(consulta,out);};
 const tareas=[todas('fechaLocal',{eq:{fechaLocal:fecha}}),todas('fecha_inicio',{eq:{fecha_inicio:fecha}}),store.queryRango('eventos','dateTime',fecha,fecha+'\uf8ff').then(rows=>anotar('dateTime',rows))];
 for(const u of urls)tareas.push(todas('link',{eq:{link:u}}),todas('enlace_original',{eq:{enlace_original:u}}),todas('urlsFuente',{contiene:{urlsFuente:u}}));
 for(const x of sourceIds)tareas.push(todas('sourceIdsFuente',{contiene:{sourceIdsFuente:x}}));
 if(candidato.sesionId)tareas.push(todas('sesionId',{eq:{sesionId:candidato.sesionId}}));
 // idsExtra: eventos a los que apunta una reserva de origen o una identidad calculada (pueden tener otra fecha).
 for(const k of new Set(idsExtra.filter(Boolean)))tareas.push(store.get('eventos',k).then(r=>anotar('id',r?[r]:[])));
 await Promise.all(tareas);
 consultas.sort((a,b)=>a.consulta.localeCompare(b.consulta));
 return {docs:[...vistos.keys()].sort().map(k=>vistos.get(k)),consultas,estrategia:'indexada'};
}
