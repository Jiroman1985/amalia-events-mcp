// Búsqueda pública por ciudad. Por defecto solo eventos verificados. Los accesos con la acción
// «read_unverified» reciben además los no verificados, siempre marcados como tales.
export const PERMISO_SIN_VERIFICAR = 'read_unverified';
export const AVISO_SIN_VERIFICAR = 'Sin verificar: confirma fecha, hora y lugar en la fuente antes de ir.';
export const incluyeSinVerificar = principal => principal?.actions?.includes(PERMISO_SIN_VERIFICAR) === true;

const hoyMadrid = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const enPlazo = (d, desde, hasta) => !d.conflictos?.length && d.retirado !== true && d.activa !== false &&
  (d.fechaFinLocal || d.fechaLocal) >= desde && (!hasta || d.fechaLocal <= hasta);

const sinVerificarPublicable = d => (d.verificationStatus === 'capturado' || !d.verificationStatus) &&
  d.prueba !== true && !/cancel|retirad/i.test(String(d.estado || '')) && Boolean(d.titulo || d.nombre);

const ficha = r => ({ eventId: r.id, negocioId: r.data.negocioId, titulo: r.data.titulo, descripcion: r.data.descripcion, city: r.data.city,
  fechaLocal: r.data.fechaLocal, horaLocal: r.data.horaLocal, horarioTexto: r.data.horarioTexto, dateTime: r.data.dateTime,
  timeZone: r.data.timeZone, sesionId: r.data.sesionId, image: r.data.image, link: r.data.link, fuentes: r.data.fuentes });

function fichaMarcada(r) {
  const verificado = r.data.verificationStatus === 'verificado';
  return { ...ficha(r), titulo: r.data.titulo || r.data.nombre, link: r.data.link || r.data.enlace_original || r.data.fuentes?.[0]?.url,
    verificado, estadoVerificacion: verificado ? 'verificado' : 'sin_verificar', ...(verificado ? {} : { aviso: AVISO_SIN_VERIFICAR }) };
}

export async function buscarEventosPublicos(store, input, principal, { hoy = hoyMadrid(), tamPagina = 300, maxPaginas = 20 } = {}) {
  const desde = input.desde || hoy;
  if (!incluyeSinVerificar(principal)) {
    const rows = await store.list('eventos', { city: input.city, cursor: input.cursor, limit: input.limit });
    return { source: 'Firestore/eventos',
      eventos: rows.filter(r => r.data.verificationStatus === 'verificado' && enPlazo(r.data, desde, input.hasta)).map(ficha),
      nextCursor: rows.length === input.limit ? rows.at(-1).id : null };
  }
  // Se recorren páginas internas hasta reunir `limit` resultados: el cliente no debe recibir páginas casi vacías.
  const elegidos = [];
  let cursor = input.cursor, nextCursor = null;
  for (let pagina = 0; pagina < maxPaginas; pagina++) {
    const rows = await store.list('eventos', { city: input.city, cursor, limit: tamPagina });
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i].data;
      if (!enPlazo(d, desde, input.hasta) || !(d.verificationStatus === 'verificado' || sinVerificarPublicable(d))) continue;
      elegidos.push(rows[i]);
      if (elegidos.length === input.limit) {
        nextCursor = i < rows.length - 1 || rows.length === tamPagina ? rows[i].id : null;
        break;
      }
    }
    if (elegidos.length === input.limit || rows.length < tamPagina) break;
    cursor = rows.at(-1).id;
    if (pagina === maxPaginas - 1) nextCursor = cursor;
  }
  const orden = r => `${r.data.fechaLocal || ''} ${r.data.horaLocal || '99'}`;
  const eventos = elegidos.sort((a, b) => orden(a).localeCompare(orden(b))).map(fichaMarcada);
  return { source: 'Firestore/eventos', incluyeSinVerificar: true,
    instrucciones: 'Al mostrar un evento con verificado=false, di claramente que está SIN VERIFICAR e incluye su enlace.',
    eventos, nextCursor };
}
