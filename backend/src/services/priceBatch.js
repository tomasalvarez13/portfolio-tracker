// Carga de precios obtenidos fuera del backend (POST /api/prices/batch).

import { query } from '../config/db.js';
import { todayCL, isWeekend } from '../utils/dates.js';
import { guardarDolar, resolverDolarGuardado, upsertPrice } from './priceService.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const positivo = (v) => v != null && Number.isFinite(Number(v)) && Number(v) > 0;

/**
 * Cierra el job de esa fecha, exista o no.
 *
 * Crearlo ya resuelto evita que `enqueue` lo encole igual —siempre encola la
 * última fecha esperada, aunque no haya hueco— y que el worker salga a pedirle
 * el precio a una fuente que no le responde.
 */
async function cerrarJob(instrumentId, date, source) {
  await query(
    `INSERT INTO price_fetch_jobs (instrument_id, date, status, source_used)
     VALUES ($1, $2, 'done', $3)
     ON CONFLICT (instrument_id, date) DO UPDATE
       SET status = 'done', source_used = EXCLUDED.source_used, last_error = NULL,
           next_retry_at = NULL, locked_at = NULL, updated_at = NOW()`,
    [instrumentId, date, source]
  );
}

/**
 * Guarda un lote de precios y, opcionalmente, la serie del dólar.
 *
 * El dólar va primero: los precios se convierten con el de SU fecha, no con el
 * último, porque un lote normalmente trae varias semanas.
 *
 * Una fila inválida no bota el lote: se informa en `failures` y el resto entra.
 */
export async function guardarLote({ prices = [], dolar = [] }) {
  const dolarOk = dolar.filter((d) => ISO.test(d?.date) && positivo(d?.usd_clp));
  await guardarDolar(dolarOk);

  const hoy = todayCL();
  const failures = [];
  const validos = [];
  for (const p of prices) {
    const date = p?.date || hoy;
    const conPrecio = p?.price_clp != null || p?.price_usd != null;
    const precioOk = conPrecio
      && (p.price_clp == null || positivo(p.price_clp))
      && (p.price_usd == null || positivo(p.price_usd));
    if (!p?.instrument_id) failures.push({ ...p, error: 'instrument_id requerido' });
    else if (!ISO.test(date)) failures.push({ ...p, error: 'date inválida' });
    else if (!precioOk) failures.push({ ...p, error: 'precio inválido' });
    else validos.push({ ...p, date });
  }

  let ok = 0;
  if (validos.length > 0) {
    const fechas = validos.map((p) => p.date).sort();
    const usdEn = await resolverDolarGuardado(fechas[0], fechas[fechas.length - 1]);
    for (const p of validos) {
      const source = p.source || 'scraper';
      try {
        await upsertPrice({
          instrumentId: p.instrument_id, date: p.date,
          priceClp: p.price_clp, priceUsd: p.price_usd,
          source, usdClp: usdEn(p.date),
        });
        if (!isWeekend(p.date)) await cerrarJob(p.instrument_id, p.date, source);
        ok++;
      } catch (e) {
        failures.push({ instrument_id: p.instrument_id, date: p.date, error: e.message });
      }
    }
  }

  return { ok, dolar: dolarOk.length, failed: failures.length, failures };
}
