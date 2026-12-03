// Acceso MCP SIN autenticación (/publico/mcp): una sola herramienta de lectura, buscar_eventos_publicos.
// Es accesible por cualquiera en Internet, así que va aparte de /mcp, devuelve solo campos de ficha
// pública y protege Firestore con caché y topes de consultas (globales: el cliente suele ser un único
// intermediario para todos sus usuarios).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { buscarEventosPublicos, PERMISO_SIN_VERIFICAR } from './busqueda-publica.mjs';

const ANONIMO = Object.freeze({ id: 'publico', actions: ['read_public', PERMISO_SIN_VERIFICAR], businesses: [] });
const CAMPOS = ['eventId', 'titulo', 'descripcion', 'city', 'fechaLocal', 'horaLocal', 'horarioTexto', 'image', 'link', 'verificado', 'estadoVerificacion', 'aviso'];
const FECHA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa el formato AAAA-MM-DD');

export function crearAccesoPublico(store, { version, ahora = () => Date.now(), porMinuto = 30, porDia = 1000, cacheMs = 300000, maxCache = 300, simultaneas = 3 } = {}) {
  const cache = new Map();
  let recientes = [], dia = '', delDia = 0, enCurso = 0;

  async function buscar(input) {
    const t = ahora(), hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
    const consulta = { city: input.city.trim(), desde: input.desde && input.desde > hoy ? input.desde : hoy, hasta: input.hasta, cursor: input.cursor, limit: input.limit ?? 30 };
    const clave = JSON.stringify(consulta), guardada = cache.get(clave);
    if (guardada && t - guardada.t < cacheMs) return guardada.valor;
    // Solo las consultas que llegan a Firestore consumen cupo.
    recientes = recientes.filter(x => t - x < 60000);
    if (dia !== hoy) { dia = hoy; delDia = 0; }
    if (recientes.length >= porMinuto || delDia >= porDia || enCurso >= simultaneas) throw new Error('limite');
    recientes.push(t); delDia++; enCurso++;
    try {
      const r = await buscarEventosPublicos(store, consulta, ANONIMO, { hoy, maxPaginas: 10 });
      const valor = { instrucciones: r.instrucciones, nextCursor: r.nextCursor,
        eventos: r.eventos.map(e => Object.fromEntries(CAMPOS.filter(c => e[c] !== undefined).map(c => [c, e[c]]))) };
      cache.delete(clave); cache.set(clave, { t, valor });
      if (cache.size > maxCache) cache.delete(cache.keys().next().value);
      return valor;
    } finally { enCurso--; }
  }

  function servidor() {
    const m = new McpServer({ name: 'amalia-eventos', version }, { instructions: 'Agenda de eventos locales de AMALIA, solo lectura. Los eventos con verificado=false deben mostrarse como SIN VERIFICAR, con su enlace.' });
    m.registerTool('buscar_eventos_publicos', {
      description: 'Busca eventos por ciudad (nombre exacto, con tildes: «Málaga») y fechas. Incluye eventos verificados y SIN VERIFICAR: al mostrar uno con verificado=false di que está sin verificar y da su enlace.',
      inputSchema: { city: z.string().min(2).max(60), desde: FECHA.optional(), hasta: FECHA.optional(), cursor: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(), limit: z.number().int().min(1).max(50).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false }
    }, async input => {
      try { const valor = await buscar(input); return { content: [{ type: 'text', text: JSON.stringify(valor) }] }; }
      catch (e) {
        const limite = e.message === 'limite';
        if (!limite) console.error(JSON.stringify({ event: 'publico_error', error: String(e.code || 'search_failed') }));
        return { isError: true, content: [{ type: 'text', text: limite ? 'Demasiadas consultas ahora mismo. Inténtalo de nuevo en unos minutos.' : 'No se ha podido hacer la búsqueda.' }] };
      }
    });
    return m;
  }

  async function atender(req, res) {
    const responder = (status, error, cabeceras = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cabeceras }); res.end(JSON.stringify({ error })); };
    if (req.method !== 'POST') return responder(405, 'method_not_allowed', { allow: 'POST' });
    const trozos = []; let total = 0;
    for await (const t of req) { total += t.length; if (total > 8192) return responder(413, 'request_too_large'); trozos.push(t); }
    let cuerpo; try { cuerpo = JSON.parse(Buffer.concat(trozos).toString('utf8')); } catch { return responder(400, 'invalid_json'); }
    if (Array.isArray(cuerpo)) return responder(400, 'batch_not_supported');
    const mcp = servidor(), transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transporte.close(); mcp.close(); });
    await mcp.connect(transporte);
    await transporte.handleRequest(req, res, cuerpo);
  }
  return { atender, buscar };
}
