// Pide los valores cuota (CMF, Superintendencia de Pensiones) y el dólar (SII) y
// los manda al backend de producción.
//
// Corre en GitHub Actions y no en el backend porque la CMF le responde 403 a la
// IP de Render. Reusa los mismos fetchers que el worker.
//
//   BACKEND_URL=… CRON_SECRET=… [LOOKBACK=15] node scripts/push-external-prices.mjs
//
// Termina con código 1 si alguna fuente falló, pero siempre después de mandar lo
// que sí se obtuvo.

import { fetchSerieFondoCmf } from '../src/services/fetchers/fondosCmfFetcher.js';
import { fetchSerieAfpCuota } from '../src/services/fetchers/afpFetcher.js';
import { fetchSerieDolar } from '../src/services/fetchers/dolarFetcher.js';
import { fetchConTimeout } from '../src/services/fetchers/http.js';
import { todayCL, addDays } from '../src/utils/dates.js';

const { BACKEND_URL, CRON_SECRET } = process.env;
if (!BACKEND_URL || !CRON_SECRET) {
  console.error('Faltan BACKEND_URL y CRON_SECRET');
  process.exit(1);
}
const lookback = Number(process.env.LOOKBACK) || 15;
const until = todayCL();
const since = addDays(until, -lookback);

// express.json() corta en 100 KB: de a 300 filas va con holgura.
const FILAS_POR_LOTE = 300;
let fallas = 0;

async function backend(path, { intentos = 1, ...opts } = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetchConTimeout(`${BACKEND_URL}${path}`, {
        timeoutMs: 60_000, ...opts,
        headers: { 'x-cron-secret': CRON_SECRET, 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error(`${path} respondió ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i >= intentos) throw e;
      console.log(`  ${e.message}; reintento ${i}/${intentos - 1}`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

async function enviar(body) {
  const r = await backend('/api/prices/batch', { method: 'POST', body: JSON.stringify(body), intentos: 3 });
  if (r.failed) {
    fallas++;
    console.log(`::warning::el backend rechazó ${r.failed} fila(s): ${JSON.stringify(r.failures.slice(0, 5))}`);
  }
}

/**
 * Una fuente que falla se reporta y no bota al resto. Tres intentos: el SII y la
 * CMF cortan conexiones de vez en cuando y a la segunda responden.
 */
async function intentar(nombre, fn, intentos = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i < intentos) {
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }
      fallas++;
      console.log(`::warning::${nombre}: ${e.message}`);
      return [];
    }
  }
}

function pedir(inst) {
  if (inst.api_source === 'cmf') {
    return fetchSerieFondoCmf({
      admin: inst.meta?.admin, codigo: inst.external_id, serie: inst.meta?.serie || 'A', since, until,
    });
  }
  return fetchSerieAfpCuota({
    afp: inst.external_id, tipoFondo: inst.meta?.tipo_fondo || 'A', since, until,
  });
}

// Render free duerme la instancia: el primer request puede tardar o fallar.
const { instruments } = await backend('/api/prices/pending', { intentos: 10 });
const objetivo = instruments.filter((i) => ['cmf', 'sp'].includes(i.api_source)
  && i.fetch_enabled !== false && (i.status ?? 'active') === 'active' && i.canonical_id == null);
console.log(`${objetivo.length} instrumentos CMF/SP, ventana ${since} a ${until}`);

const dolar = await intentar('dólar', () => fetchSerieDolar(since, until));
console.log(`dólar: ${dolar.length} valores, último ${dolar.at(-1)?.date ?? '—'}`);
if (dolar.length) await enviar({ dolar });

// Dos en paralelo, el mismo límite que usa la cola para estas fuentes.
const cola = [...objetivo];
const filas = [];
await Promise.all([0, 1].map(async () => {
  for (let inst = cola.shift(); inst; inst = cola.shift()) {
    const actual = inst;
    const serie = await intentar(actual.name, async () => {
      const s = await pedir(actual);
      if (s.length === 0) throw new Error(`sin valores entre ${since} y ${until}`);
      return s;
    });
    console.log(`${actual.name}: ${serie.length} valores, último ${serie.at(-1)?.date ?? '—'}`);
    filas.push(...serie.map((p) => ({
      instrument_id: actual.id, date: p.date, price_clp: p.price_clp, source: actual.api_source,
    })));
  }
}));

for (let i = 0; i < filas.length; i += FILAS_POR_LOTE) {
  await enviar({ prices: filas.slice(i, i + FILAS_POR_LOTE) });
}

console.log(`total: ${filas.length} precios enviados, ${fallas} falla(s)`);
process.exit(fallas ? 1 : 0);
