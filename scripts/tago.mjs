import { readFileSync, writeFileSync } from 'node:fs';

const base = 'https://apis.data.go.kr/1613000/TrainInfo/';
const key = process.env.TAGO_SERVICE_KEY?.trim();
const mode = process.argv[2] ?? 'probe';
if (!key || !['probe', 'update'].includes(mode)) throw new Error('TAGO_SERVICE_KEY and probe/update mode are required');

const data = JSON.parse(readFileSync('timetable/data.json', 'utf8'));
const { version: baseVersion } = JSON.parse(readFileSync('timetable/meta.json', 'utf8'));
const station = '나주';
const routes = new Map();
for (const train of data) {
  const i = train.stops.findIndex((stop) => stop.station === station);
  if (i <= 0) continue;
  const origin = train.stops[i - 1].station;
  if (!routes.has(origin)) routes.set(origin, new Map());
  const trains = routes.get(origin);
  const id = normalizeId(train.id);
  if (id) trains.set(id, trains.has(id) ? null : train);
}

function normalizeId(value) {
  return /^\d+$/.test(String(value)) ? String(value).replace(/^0+(?=\d)/, '') : null;
}

function normalizeType(value) {
  return String(value).replace(/\([AB]-type\)$/i, '').replace(/호$/, '');
}

function ymd(offset) {
  return new Date(Date.now() + 32400000 + offset * 86400000).toISOString().slice(0, 10);
}

async function get(operation, params = {}) {
  const rows = [];
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({ serviceKey: key, _type: 'json', numOfRows: '100', pageNo: String(page), ...params });
    let response, json;
    try {
      response = await fetch(`${base}${operation}?${query}`, { signal: AbortSignal.timeout(20000), redirect: 'error' });
      if (!response.ok) throw new Error();
      json = await response.json();
    } catch {
      throw new Error(`${operation}: response unavailable${response ? ` (HTTP ${response.status})` : ''}`);
    }
    const { header, body } = json.response ?? {};
    if (!['00', '0'].includes(String(header?.resultCode)) || !body) throw new Error(`${operation}: TAGO result error`);
    const items = body.items?.item;
    if (items) rows.push(...(Array.isArray(items) ? items : [items]));
    if (body.totalCount == null || rows.length === Number(body.totalCount)) return rows;
    if (!items || rows.length > Number(body.totalCount)) break;
  }
  throw new Error(`${operation}: incomplete page results`);
}

const cities = await get('GetCtyCodeList');
const city = cities.find(({ cityname }) => /^전남|^전라남/.test(cityname));
const gwangju = cities.find(({ cityname }) => /^광주/.test(cityname));
if (!city || !gwangju) throw new Error('TAGO: Jeonnam/Gwangju city codes missing');
const stations = (await Promise.all([city, gwangju].map(({ citycode }) => get('GetCtyAcctoTrainSttnList', { cityCode: String(citycode) })))).flat();
const node = (name) => {
  const nodes = stations.filter((item) => [name, `${name}역`].includes(item.nodename));
  if (nodes.length !== 1 || !nodes[0].nodeid) throw new Error(`TAGO: station ID unavailable for ${name}`);
  return nodes[0].nodeid;
};
const arrival = node(station);
const pairs = [...routes].map(([origin, trains]) => ({ departure: node(origin), trains }));
if (!pairs.length) throw new Error('No timetable routes to 나주');

const dates = {};
const matchedTypes = new Set();
for (let day = 0; day < (mode === 'probe' ? 2 : 15); day++) {
  const date = ymd(day);
  const depPlandTime = date.replaceAll('-', '');
  const matches = new Map();
  for (const { departure, trains } of pairs) {
    const rows = await get('GetStrtpntAlocFndTrainInfo', { depPlaceId: departure, arrPlaceId: arrival, depPlandTime });
    for (const row of rows) {
      const train = trains.get(normalizeId(row.trainno));
      if (!train || normalizeType(train.type) !== normalizeType(row.traingradename)) continue;
      const stamp = String(row.arrplandtime);
      if (!new RegExp(`^${depPlandTime}([01]\\d|2[0-3])[0-5]\\d[0-5]\\d$`).test(stamp)) continue;
      const time = `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}`;
      const id = `${station}|${train.direction}|${train.id}`;
      if (matches.has(id) && matches.get(id) !== time) matches.set(id, null);
      else matches.set(id, time);
      matchedTypes.add(train.type);
    }
  }
  const entries = [...matches].filter(([, time]) => time).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length) dates[date] = Object.fromEntries(entries);
}

const counts = Object.fromEntries(Object.entries(dates).map(([date, entries]) => [date, Object.keys(entries).length]));
console.log(JSON.stringify({ matches: counts, types: [...matchedTypes].sort() }));
if (!Object.keys(dates).length) throw new Error('TAGO: no confirmed arrivals');
if (mode === 'update') writeFileSync('timetable/tago.json', JSON.stringify({ baseVersion, generatedAt: Date.now(), dates }) + '\n');
