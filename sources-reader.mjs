import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import { registrarFuente } from './registro-fuentes.mjs';
import { PROVINCIAS } from './territorio.mjs';
import { fail, authorize, hash, businessReferenceUrl } from './event-domain.mjs';
import { buscarFichas, listarVencidas, resumenFuentes } from './fuentes-consultas.mjs';

export const SOURCE_READER_ACTION = 'sources_read';
export const SOURCE_INGEST_ACTION = 'sources_ingest';
export const PUBLIC_INGEST_ACTION = 'public_venue_ingest';
const INGEST_EVENT_TOOLS = new Set(['preparar_admision','admitir_candidato','consultar_recibo_admision','subir_imagen']);
const BUSINESS_ID = /^[a-zA-Z0-9_-]{4,80}$/;

function businessList(v) {
  return Array.isArray(v) && v.length >= 1 && v.length <= 20 && new Set(v).size === v.length
    && v.every(x => typeof x === 'string' && BUSINESS_ID.test(x));
}

export function guardedIngestHandler(name, fn, principal) {
  if (!INGEST_EVENT_TOOLS.has(name)) return null;
  return input => {
    const event = name === 'admitir_candidato' ? input.evento : input;
    if (name !== 'consultar_recibo_admision' || event.negocioId) {
      if (!event.negocioId) fail('business_forbidden');
      authorize(principal, event.negocioId, name === 'consultar_recibo_admision' ? 'read' : 'admit');
    }
    if (name === 'preparar_admision' || name === 'admitir_candidato') {
      if (event.verificationStatus != null && event.verificationStatus !== 'capturado') fail('forbidden');
      if (event.procedenciaRegistro || event.programa || event.confirmarOtraSesion || event.conflictos?.length) fail('forbidden');
    }
    return fn(input);
  };
}
const ID = /^sources-[a-z][a-z0-9-]{0,31}$/;
const HEX = /^[0-9a-f]{64}$/;

// Registry only for source readers. Missing, invalid or ambiguous configuration grants nothing.
export function readSourceReaders(path, { now = Date.now, cacheMs = 3000 } = {}) {
  let cached = [], next = -Infinity;
  return () => {
    if (!path) return [];
    const t = now();
    if (t < next) return cached;
    next = t + cacheMs;
    cached = [];
    try {
      const file = statSync(path);
      if (!file.isFile() || file.size > 64 * 1024) return cached;
      const rows = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(rows) || rows.length > 50) return cached;
      const ids = new Set(), hashes = new Set();
      for (const row of rows) {
        if (!row || typeof row.id !== 'string' || typeof row.tokenHash !== 'string'
            || !ID.test(row.id) || !HEX.test(row.tokenHash) || ids.has(row.id)
            || hashes.has(row.tokenHash)) return cached;
        const keys = Object.keys(row).sort().join(',');
        if (keys !== 'id,tokenHash' &&
            !(keys === 'businesses,id,profile,tokenHash' && row.profile === 'ingest' && businessList(row.businesses)) &&
            !(keys === 'id,profile,tokenHash' && row.profile === 'public_ingest')) return cached;
        ids.add(row.id); hashes.add(row.tokenHash);
      }
      cached = rows.map(({ id, tokenHash, profile, businesses }) => profile === 'ingest'
        ? { id, tokenHash, actions: [SOURCE_INGEST_ACTION, 'admit', 'read', 'register_source'], businesses }
        : profile === 'public_ingest'
          ? { id, tokenHash, actions: [PUBLIC_INGEST_ACTION, 'register_source'], businesses: [] }
          : { id, tokenHash, actions: [SOURCE_READER_ACTION], businesses: [] });
    } catch { /* fail closed; never log material from the registry */ }
    return cached;
  };
}

function publicWeb(value) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value), h = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || !h.includes('.')
        || isIP(h) || /\.(local|internal|test|localhost)$/.test(h)) return null;
    u.hash = ''; u.search = '';
    return u.href;
  } catch { return null; }
}

const SOURCE_FIELDS = ['fuenteId','codigo','nombre','tipo','ambito','ccaa','provincia','comarca','municipio','zona','canal','estado','ultimaRevision','proximaRevision','eventosEncontrados'];
function publicSource(f) {
  const out = Object.fromEntries(SOURCE_FIELDS.map(k => [k, f[k] ?? null]));
  out.url = publicWeb(f.url);
  out.redes = {};
  for (const k of ['instagram', 'facebook', 'tiktok', 'x', 'youtube']) {
    const v = f.redes?.[k];
    const web = publicWeb(v);
    if (web) out.redes[k] = web;
    else if (typeof v === 'string' && /^@?[a-zA-Z0-9_.-]{1,60}$/.test(v)) out.redes[k] = v;
  }
  return out;
}

export function registerSourceReader(m, expose, store, principal) {
  // Synthetic ability for the three source functions ONLY; never passed to the general tool registry.
  const reader = { id: principal.id, actions: ['read'], businesses: [] };
  const q = size => z.string().trim().min(1).max(size).optional();
  expose(m, 'buscar_fuente', 'Busca fichas del registro de fuentes; solo lectura.', {
    codigo: q(40), url: z.string().url().max(500).optional(), nombre: q(160), municipio: q(120),
  }, async input => {
    const out = await buscarFichas(store, input, reader);
    return { total: out.total, fuentes: out.fuentes.map(publicSource) };
  }, true);
  expose(m, 'listar_fuentes_vencidas', 'Lista fuentes pendientes de revisión por zona o provincia.', {
    zona: q(120), provincia: q(120), limite: z.number().int().min(1).max(50).optional(), desde: z.number().int().min(0).optional(),
  }, async input => {
    const out = await listarVencidas(store, { ...input, limite: input.limite ?? 30 }, reader);
    return { ...out, items: out.items.map(publicSource) };
  }, true);
  expose(m, 'resumen_fuentes', 'Devuelve totales por estado y territorio, sin datos de contacto.', {
    top: z.number().int().min(1).max(30).optional(),
  }, async input => {
    const r = await resumenFuentes(store, input, reader);
    return { total: r.total, porEstado: r.porEstado, porZona: r.porZona, vencidas: { total: r.vencidas.total, porZona: r.vencidas.porZona }, sinRevisar: r.sinRevisar, generado: r.generado };
  }, true);
  return m;
}

export function registerSourceIntake(m, expose, store, principal) {
  const q = size => z.string().trim().min(1).max(size).optional();
  expose(m, 'registrar_fuente', 'Crea una fuente nueva como descubierta. No modifica fichas existentes.', {
    canal: z.enum(['web','instagram','tiktok']),
    url: z.string().url().max(500).optional(), usuario: q(40),
    nombreEntidad: z.string().trim().min(2).max(160),
    municipio: q(120), provincia: q(120), region: q(120),
    ambito: z.enum(['municipio','comarca','provincia','region','nacional']).optional(),
    via: z.string().trim().min(1).max(500),
    soloComprobar: z.boolean().optional(),
  }, async input => {
    if (input.url) {
      const url = publicWeb(input.url);
      if (!url) fail('fuente_url_invalida');
      input = { ...input, url };
    }
    const r = await registrarFuente(store, input, principal);
    return Object.fromEntries(['registrada','rechazada','disponible','yaExistia','fuenteId','motivoRechazo','mensaje']
      .filter(k => r[k] !== undefined).map(k => [k,r[k]]));
  });
  return m;
}


// Legacy records created by the public-source intake, not Firebase-auth businesses.
const VENUE_ID = /^biz_[a-f0-9]{32}$/;
const normVenue = v => typeof v === 'string' ? v.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim() : '';
function officialUrl(v) {
  const clean = publicWeb(v);
  if (!clean?.startsWith('https://')) return null;
  try { businessReferenceUrl(clean); return clean; } catch { return null; }
}
export function eligibleVenue(row) {
  const d=row?.data;
  return !!d && VENUE_ID.test(row.id ?? '') && d.uid === row.id &&
    d.origenRegistro === 'mcp_scraping' && d.estado === 'activo' &&
    !d.email && !d.ownerId && !d.usuarioId && !d.contacto && !d.clienteId && !d.suscripcion && !d.plan &&
    ['sitioWeb','instagram','facebook','tiktok','youtube'].some(k => officialUrl(d.fuentesInformacion?.[k]));
}
export async function readPublicVenueScope(store, id, principal) {
  if (!VENUE_ID.test(id ?? '')) fail('business_forbidden');
  const row=await store.get('negocios',id);
  if (!eligibleVenue(row)) fail('business_forbidden');
  // Internal, single-venue principal for the original admission and media guards.
  return { ...principal, actions: ['read','admit'], businesses: [id] };
}
function shownVenue(row){
  return { negocioId:row.id,nombre:row.data.nombre,municipio:row.data.ciudad ?? null,provincia:row.data.provincia ?? null };
}
export function registerVenues(m, expose, store, principal){
  const field = z.string().trim().min(2).max(120);
  expose(m,'buscar_recinto','Busca recintos del catálogo público por nombre y municipio. No consulta el CRM.',{
    nombre:z.string().trim().min(2).max(160), municipio:field,
  }, async input => {
    const rows=await store.list('negocios',{name:input.nombre,limit:20});
    return {recintos:rows.filter(r=>eligibleVenue(r) && normVenue(r.data.ciudad)===normVenue(input.municipio)).map(shownVenue)};
  },true);
  expose(m,'registrar_recinto','Registra un recinto público nuevo con fuente HTTPS, sin crear cuenta ni editar fichas existentes.',{
    nombre:z.string().trim().min(2).max(160), municipio:field, provincia:field,
    fuente:z.string().url().max(500), soloComprobar:z.boolean().optional(),
  }, async input => {
    if(!principal.actions.includes(PUBLIC_INGEST_ACTION))fail('forbidden');
    const fuente=officialUrl(input.fuente);
    if(!fuente)fail('fuente_url_invalida');
    const ciudad=normVenue(input.municipio), nombre=normVenue(input.nombre), provincia=normVenue(input.provincia);
    const oficial=PROVINCIAS.find(x=>normVenue(x)===provincia);
    if(!oficial)fail('fuente_provincia_invalida');
    if(!ciudad || !nombre)fail('fuente_nombre_invalido');
    const id='biz_'+hash(JSON.stringify(['amalia-public-venue',nombre,ciudad,provincia])).slice(0,32);
    const prior=await store.get('negocios',id);
    if(prior){
      if(!eligibleVenue(prior))fail('recinto_requiere_revision');
      return {creado:false,yaExistia:true,...shownVenue(prior)};
    }
    const rows=await store.list('negocios',{name:input.nombre,limit:20});
    const same=rows.filter(r=>!r.data.ciudad || normVenue(r.data.ciudad)===ciudad);
    if(same.length){
      if(same.length!==1 || !eligibleVenue(same[0]) || !same[0].data.ciudad)fail('recinto_requiere_revision');
      return {creado:false,yaExistia:true,...shownVenue(same[0])};
    }
    if(input.soloComprobar)return {creado:false,disponible:true,escrito:false};
    const now=new Date().toISOString();
    const data={uid:id,nombre:input.nombre,name:input.nombre,ciudad:input.municipio,provincia:oficial,
      estado:'activo',origenRegistro:'mcp_scraping',claseRegistro:'recinto_publico_amalia',email:'',
      fuentesInformacion:{sitioWeb:fuente},fechaCreacion:now,fechaActualizacion:now,createdBy:principal.id};
    try { await store.write('negocios',id,data,{create:true}); }
    catch(e){
      if(e.code!=='version_conflict')throw e;
      const again=await store.get('negocios',id);
      if(!eligibleVenue(again))fail('recinto_requiere_revision');
      return {creado:false,yaExistia:true,...shownVenue(again)};
    }
    return {creado:true,cuentaFirebaseAuth:false,...shownVenue({id,data})};
  });
}
