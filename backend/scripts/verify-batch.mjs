// Verificación de la carga por lote (POST /api/prices/batch) y del lector del SII.
//
// No sale a la red. ESCRIBE DATOS: solo corre contra una base local:
//   DATABASE_URL="postgres://postgres:dry@localhost:55432/dryrun" \
//   SUPABASE_URL=http://localhost:54321 SUPABASE_ANON_KEY=x \
//   SUPABASE_SERVICE_ROLE_KEY=x npm run verify:batch

const DB = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(DB)) {
  console.error('Este script escribe datos: solo corre contra una DATABASE_URL local.');
  process.exit(1);
}

const { query, pool } = await import('../src/config/db.js');
const { guardarLote } = await import('../src/services/priceBatch.js');
const { carryForward } = await import('../src/services/priceService.js');
const { parseSii } = await import('../src/services/fetchers/dolarFetcher.js');

let fails = 0;
const check = (n, got, want) => { const ok = String(got) === String(want); if (!ok) fails++; console.log(`${ok ? '  ok  ' : ' FALLA'} ${n}: got=${got} want=${want}`); };
const EXT = `LOTE-${String(process.hrtime.bigint()).slice(-9)}`;
let id;

try {
  console.log('\n— lector del SII');
  const html = `<div class='meses' id='mes_diciembre'><tr>
    <th width='40'><strong>1</strong></th><td width='200'>1034.97</td>
    <th width='40'><strong>12</strong></th><td width='200'></td></tr></div>
    <div class='meses' id='mes_enero'><tr><th><strong>2</strong></th><td>1.001,50</td></tr></div>
    <div id='mes_all'><tr><th id='f3'>3</th><td>555.5</td></tr></div>`;
  const serie = parseSii(html, 2026);
  check('omite días vacíos y la tabla resumen', serie.length, 2);
  check('asigna el mes correcto', serie.find((p) => p.date === '2026-12-01')?.usd_clp, 1034.97);
  check('entiende el formato chileno', serie.find((p) => p.date === '2026-01-02')?.usd_clp, 1001.5);

  console.log('\n— carga por lote');
  id = (await query(
    `INSERT INTO instruments (name, type, currency, api_source, external_id)
     VALUES ($1,'fondo_mutuo_cl','CLP','cmf',$1) RETURNING id`, [EXT])).rows[0].id;
  const precio = async (d) => (await query(
    'SELECT price_clp, price_usd, is_stale FROM prices WHERE instrument_id=$1 AND date=$2', [id, d])).rows[0];

  // 2019-03-04 es lunes, 2019-03-05 martes, 2019-03-09 sábado.
  await query(`INSERT INTO prices (instrument_id,date,price_clp,source) VALUES ($1,'2019-03-01',100,'cmf')`, [id]);
  await carryForward(id, '2019-03-05');
  await query(`INSERT INTO price_fetch_jobs (instrument_id,date,status,attempts,last_error)
               VALUES ($1,'2019-03-05','failed',4,'CMF respondió 403')`, [id]);

  const r = await guardarLote({
    dolar: [{ date: '2019-03-04', usd_clp: 800 }, { date: '2019-03-05', usd_clp: 1000 }, { date: 'x', usd_clp: 1 }],
    prices: [
      { instrument_id: id, date: '2019-03-04', price_clp: 1600, source: 'cmf' },
      { instrument_id: id, date: '2019-03-05', price_clp: 2000, source: 'cmf' },
      { instrument_id: id, date: '2019-03-09', price_clp: 3000, source: 'cmf' },
      { instrument_id: id, date: '2019-03-06', price_clp: 0 },
      { instrument_id: 2147483647, date: '2019-03-06', price_clp: 5 },
    ],
  });
  check('guarda las filas válidas', r.ok, 3);
  check('informa las inválidas sin botar el lote', r.failed, 2);
  check('descarta el dólar inválido', r.dolar, 2);
  check('convierte con el dólar de su fecha', Number((await precio('2019-03-04')).price_usd), 2);
  check('el sábado usa el dólar anterior', Number((await precio('2019-03-09')).price_usd), 3);
  const pisado = await precio('2019-03-05');
  check('el precio real pisa el arrastrado', `${Number(pisado.price_clp)}/${pisado.is_stale}`, '2000/false');

  const jobs = (await query(
    `SELECT date::text d, status, last_error FROM price_fetch_jobs WHERE instrument_id=$1 ORDER BY date`, [id])).rows;
  check('cierra el job fallido y crea el que faltaba, sin sábado',
    jobs.map((j) => `${j.d}:${j.status}:${j.last_error}`).join(' '), '2019-03-04:done:null 2019-03-05:done:null');

  console.log(fails === 0 ? '\n=== TODO OK ===' : `\n=== ${fails} FALLA(S) ===`);
} catch (e) {
  console.error('\nERROR:', e.message); fails++;
} finally {
  if (id) await query('DELETE FROM instruments WHERE id=$1', [id]);
  await query(`DELETE FROM exchange_rates WHERE date BETWEEN '2019-01-01' AND '2019-12-31'`);
  await pool.end();
  process.exit(fails === 0 ? 0 : 1);
}
