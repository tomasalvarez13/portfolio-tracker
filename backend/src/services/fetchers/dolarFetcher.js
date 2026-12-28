// Dólar observado del Banco Central, publicado por el SII.
//
// Fuente principal: la tabla anual del SII.
//   GET https://www.sii.cl/valores_y_fechas/dolar/dolar<AÑO>.htm
//   Un <div id='mes_<nombre>'> por mes, con pares <th>día</th><td>valor</td>.
//   Los días sin dólar observado (fines de semana, feriados) vienen vacíos.
//
// Respaldo: mindicador.cl, que era la única fuente. Cuando dejó de responder el
// dólar quedó congelado semanas sin que nada lo avisara, y con él la valorización
// en pesos de todo lo que cotiza en USD.

import { fetchConTimeout } from './http.js';

const SII = 'https://www.sii.cl/valores_y_fechas/dolar';
const MINDICADOR = 'https://mindicador.cl/api/dolar';

const MESES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

/** "1034.97", "1034,97" o "1.034,97" -> 1034.97 */
function parseValor(texto) {
  const t = texto.replace(/&nbsp;/g, '').trim();
  if (!t) return NaN;
  return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t);
}

/**
 * Extrae la serie de la página anual del SII. Exportada para poder probarla sin red.
 * @returns {Array<{date: string, usd_clp: number}>}
 */
export function parseSii(html, year) {
  const salida = [];
  MESES.forEach((mes, i) => {
    // El bloque termina donde empieza el siguiente: la página cierra con una
    // tabla resumen (mes_all) que repite los datos en otro formato.
    const desde = html.search(new RegExp(`id=['"]mes_${mes}['"]`));
    if (desde < 0) return;
    const resto = html.slice(desde + 1);
    const hasta = resto.search(/id=['"]mes_/);
    const bloque = hasta < 0 ? resto : resto.slice(0, hasta);

    const celdas = /<th[^>]*>\s*(?:<strong>)?\s*(\d{1,2})\s*(?:<\/strong>)?\s*<\/th>\s*<td[^>]*>([^<]*)<\/td>/gi;
    for (const [, dia, texto] of bloque.matchAll(celdas)) {
      const usd_clp = parseValor(texto);
      if (!Number.isFinite(usd_clp) || usd_clp <= 0) continue;
      const mm = String(i + 1).padStart(2, '0');
      salida.push({ date: `${year}-${mm}-${dia.padStart(2, '0')}`, usd_clp });
    }
  });
  return salida;
}

async function serieSii(since, until) {
  const salida = [];
  for (let y = Number(since.slice(0, 4)); y <= Number(until.slice(0, 4)); y++) {
    const res = await fetchConTimeout(`${SII}/dolar${y}.htm`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    // La página del año nuevo no existe hasta que se publica el primer valor.
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`SII respondió ${res.status} para el dólar ${y}`);
    salida.push(...parseSii(await res.text(), y));
  }
  if (salida.length === 0) throw new Error('SII: no se encontró ningún valor del dólar');
  return salida;
}

async function serieMindicador() {
  const res = await fetchConTimeout(MINDICADOR);
  if (!res.ok) throw new Error(`mindicador.cl respondió ${res.status}`);
  const serie = (await res.json())?.serie;
  if (!Array.isArray(serie) || serie.length === 0) {
    throw new Error('mindicador.cl: serie de dólar vacía');
  }
  return serie
    .map((p) => ({ date: p?.fecha?.slice(0, 10), usd_clp: Number(p?.valor) }))
    .filter((p) => p.date && Number.isFinite(p.usd_clp) && p.usd_clp > 0);
}

/**
 * El dólar observado de cada día de un rango.
 *
 * Se conservan todas las fechas: sin esto, un precio histórico se convertía
 * CLP↔USD con el dólar de hoy.
 *
 * @param {string} since - 'YYYY-MM-DD'
 * @param {string} until - 'YYYY-MM-DD', inclusive
 * @returns {Promise<Array<{date: string, usd_clp: number}>>} ordenado por fecha
 */
export async function fetchSerieDolar(since, until) {
  let serie;
  try {
    serie = await serieSii(since, until);
  } catch (eSii) {
    try {
      serie = await serieMindicador();
    } catch (eMind) {
      throw new Error(`dólar sin fuente: ${eSii.message}; ${eMind.message}`);
    }
  }
  return serie
    .filter((p) => p.date >= since && p.date <= until)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}
