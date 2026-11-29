// freno-gasto — Freno automático de gasto para new-amalia-2i5f6m SIN desactivar la facturación.
// Dos entradas:
//  · frenoPresupuesto (Pub/Sub): notificaciones del presupuesto de Billing. Si costAmount/budgetAmount >= UMBRAL
//    (por defecto 0.9), activa el freno.
//  · frenoAlerta (HTTP): webhook de una alerta de Cloud Monitoring (p. ej. lecturas Firestore > 2 M en 24 h).
//    Exige ?token=FRENO_TOKEN.
// El freno: (1) escribe amalia_config/freno {soloLectura:true,...} → el MCP rechaza altas/ediciones con
// `freno_gasto` (la web y las lecturas siguen funcionando); (2) pausa los jobs de Cloud Scheduler listados en
// JOBS_A_PAUSAR (nombres completos projects/.../locations/.../jobs/...). No borra nada. Se quita a mano:
// soloLectura=false y reanudar los jobs.
const functions = require('@google-cloud/functions-framework');
const { Firestore, FieldValue } = require('@google-cloud/firestore');
const { CloudSchedulerClient } = require('@google-cloud/scheduler');

const db = new Firestore();
const scheduler = new CloudSchedulerClient();
const UMBRAL = Number(process.env.UMBRAL || '0.9');
const JOBS = (process.env.JOBS_A_PAUSAR || '').split(',').map(s => s.trim()).filter(Boolean);

async function activarFreno(motivo, detalle) {
  const ref = db.doc('amalia_config/freno');
  const prev = await ref.get();
  if (prev.exists && prev.get('soloLectura') === true) return { yaActivo: true };
  await ref.set({ soloLectura: true, motivo, detalle, desde: new Date().toISOString(), actualizado: FieldValue.serverTimestamp() }, { merge: true });
  const pausados = [];
  for (const name of JOBS) {
    try { await scheduler.pauseJob({ name }); pausados.push(name); } catch (e) { console.error('[freno] no se pudo pausar', name, e.message); }
  }
  console.warn('[freno] ACTIVADO', motivo, JSON.stringify(detalle), 'jobs pausados:', pausados.length);
  return { activado: true, pausados };
}

functions.cloudEvent('frenoPresupuesto', async (ev) => {
  const raw = ev.data?.message?.data ? Buffer.from(ev.data.message.data, 'base64').toString() : '{}';
  const n = JSON.parse(raw);
  const coste = Number(n.costAmount), presupuesto = Number(n.budgetAmount);
  if (!presupuesto || !(coste >= 0)) return;
  if (coste / presupuesto < UMBRAL) return;
  await activarFreno('presupuesto', { coste, presupuesto, moneda: n.currencyCode, periodo: n.costIntervalStart, presupuestoNombre: n.budgetDisplayName });
});

functions.http('frenoAlerta', async (req, res) => {
  if (!process.env.FRENO_TOKEN || req.query.token !== process.env.FRENO_TOKEN) return res.status(403).send('no');
  const inc = req.body?.incident || {};
  if (inc.state && inc.state !== 'open') return res.status(200).send('ignorada');
  const r = await activarFreno('alerta_lecturas', { politica: inc.policy_name || null, resumen: inc.summary || null });
  res.status(200).json(r);
});
