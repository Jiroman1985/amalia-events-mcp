# freno-gasto

Freno automático de gasto de AMALIA. **No desactiva la facturación**: pone el MCP en solo lectura y pausa los jobs de Scheduler indicados. La web y el mapa siguen sirviendo.

## Qué hace Iñaki en consola (una vez)

1. **Tema Pub/Sub**: `gcloud pubsub topics create presupuesto-amalia --project new-amalia-2i5f6m`
2. **Presupuesto**: Billing › Budgets › «Firebase Project new-amalia-2i5f6m» › *Manage notifications* › *Connect a Pub/Sub topic* → `projects/new-amalia-2i5f6m/topics/presupuesto-amalia`.
3. **Desplegar** (desde esta carpeta):
   ```bash
   gcloud functions deploy freno-presupuesto --gen2 --region europe-west1 --runtime nodejs20 \
     --entry-point frenoPresupuesto --trigger-topic presupuesto-amalia \
     --set-env-vars UMBRAL=0.9,JOBS_A_PAUSAR=<jobs separados por comas> --project new-amalia-2i5f6m
   gcloud functions deploy freno-alerta --gen2 --region europe-west1 --runtime nodejs20 \
     --entry-point frenoAlerta --trigger-http --allow-unauthenticated \
     --set-env-vars FRENO_TOKEN=<secreto largo>,JOBS_A_PAUSAR=<...> --project new-amalia-2i5f6m
   ```
   La cuenta de servicio de la función necesita `roles/datastore.user` y `roles/cloudscheduler.admin`.
4. **Alerta diaria de lecturas** (Monitoring › Alerting › Create policy):
   - Métrica `firestore.googleapis.com/document/read_count` (recurso *Firestore Instance*), alineación **sum** en ventana de **1 día** (rolling 24 h).
   - Condición: **> 2.000.000**.
   - Canales: email `joseignacioroman@gmail.com` + **webhook** `https://<url de freno-alerta>?token=<FRENO_TOKEN>`.
   - Opcional, segunda política solo email a 1.000.000 (aviso temprano, sin freno).

## Quitar el freno

Firestore › `amalia_config/freno` → `soloLectura: false`, y reanudar los jobs (`gcloud scheduler jobs resume ...`). El MCP lo detecta en ≤ 60 s.

## Coste

Dentro de la capa gratuita (pocas invocaciones al mes). El MCP lee `amalia_config/freno` una vez por minuto (~1.440 lecturas/día, ~0,02 €/mes).
