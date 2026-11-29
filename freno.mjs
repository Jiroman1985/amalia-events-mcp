// freno.mjs — Freno de gasto: si amalia_config/freno.soloLectura === true, el MCP rechaza toda acción
// que no sea de lectura con `freno_gasto`. Lo activa la Cloud Function freno-gasto (presupuesto o alerta
// de lecturas) o un humano a mano; se quita poniendo soloLectura=false. Una lectura cada 60 s (~1.440/día).
export const frenoGasto={activo:false,motivo:null,desde:null,comprobadoEn:null};
export function aplicarFreno(doc){
 const d=doc?.data||{};
 frenoGasto.activo=d.soloLectura===true;frenoGasto.motivo=frenoGasto.activo?(d.motivo||'presupuesto'):null;frenoGasto.desde=frenoGasto.activo?(d.desde||null):null;frenoGasto.comprobadoEn=new Date().toISOString();
 return frenoGasto;
}
export function vigilarFreno(store,{cadaMs=60000}={}){
 const tick=async()=>{try{aplicarFreno(await store.get('amalia_config','freno'));}catch{/* si no se puede leer, se mantiene el último estado */}};
 tick();const t=setInterval(tick,cadaMs);t.unref?.();return ()=>clearInterval(t);
}
