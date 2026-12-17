// Trip itinerary: an ordered list of stops. Kinds:
//   start        where the bus begins its day (garage / depot), staff only, billable as deadhead
//   pickup       passengers board (first pickup + any extra pickups)
//   stop         waypoint where the bus waits (restaurant, ohel, camp visit…)
//   dropoff      passengers get off (destination or intermediate drop)
//   return_pickup passengers board for the way back
//   end          where the bus finishes (garage), staff only
// Pricing is ALWAYS entered manually; billableLines() only creates empty line items to price.
export const KINDS = { start: 'Bus starts at', pickup: 'Pickup', stop: 'Stop', dropoff: 'Drop-off', return_pickup: 'Return pickup', end: 'Bus ends at' };
const MAX = 30;
const s = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const num = (v) => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));

export function normItinerary(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, MAX).map((x) => ({
    kind: KINDS[x?.kind] ? x.kind : 'stop',
    address: s(x?.address, 300), place_id: s(x?.place_id, 200) || undefined, lat: num(x?.lat) ?? undefined, lng: num(x?.lng) ?? undefined,
    time: /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(x?.time || '') ? x.time.slice(0, 16) : '',
    wait_min: Math.max(0, Math.min(2000, parseInt(x?.wait_min, 10) || 0)) || undefined,
    pax: Math.max(0, Math.min(500, parseInt(x?.pax, 10) || 0)) || undefined,
    contact_name: s(x?.contact_name, 100) || undefined, contact_phone: s(x?.contact_phone, 40) || undefined, note: s(x?.note, 300) || undefined,
    bus_ids: Array.isArray(x?.bus_ids) ? x.bus_ids.map((b) => s(b, 20)).filter(Boolean).slice(0, 40) : undefined, // which buses serve this stop (none listed = all of them)
  })).filter((x) => x.address || x.lat);
}

/** The buses on one trip: each is its own entry, so five full-size coaches are five buses (each can have its own driver and vendor). */
export function cleanBuses(arr) {
  let list = arr;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  if (!Array.isArray(list)) return [];
  const out = [], seen = new Set();
  for (const b of list.slice(0, 40)) {
    let id = s(b?.id, 20).replace(/[^\w-]/g, '');
    if (!id || seen.has(id)) { let n = out.length + 1; while (seen.has(`b${n}`)) n++; id = `b${n}`; }
    seen.add(id);
    const cost = Math.max(0, Math.round(Number(b?.vendor_cost_cents) || 0));
    out.push({
      id, vehicle_id: Number(b?.vehicle_id) || null, label: s(b?.label, 60) || undefined,
      driver_id: Number(b?.driver_id) || undefined, vendor_id: Number(b?.vendor_id) || undefined, vendor_cost_cents: cost || undefined, driver_token: s(b?.driver_token, 60) || undefined,
      driver_status: ['acknowledged', 'en_route', 'arrived', 'picked_up', 'dropped_off', 'completed'].includes(b?.driver_status) ? b.driver_status : undefined, driver_status_at: s(b?.driver_status_at, 40) || undefined,
    });
  }
  return out;
}
/** One trip as the quote stores it (the first, and every extra trip): clean itinerary and buses, with each stop only naming buses that exist. */
export function cleanTripObj(t) {
  const o = { ...(t || {}) };
  o.buses = cleanBuses(o.buses);
  o.itinerary = normItinerary(o.itinerary);
  const ids = new Set(o.buses.map((b) => b.id));
  for (const x of o.itinerary) {
    if (!x.bus_ids) continue;
    x.bus_ids = x.bus_ids.filter((i) => ids.has(i));
    if (!x.bus_ids.length || x.bus_ids.length >= ids.size) delete x.bus_ids; // all buses is the same as saying nothing
  }
  if (o.buses.length > 1 || o.itinerary.some((x) => x.bus_ids)) { /* keep */ }
  return o;
}
export function cleanMoreTrips(arr) {
  let list = arr;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map((t) => {
    const o = cleanTripObj(t), f = summarize(o.itinerary);
    for (const k of ['pickup', 'dropoff', 'stops']) o[k] = f[k];
    for (const k of ['depart_at', 'return_at']) if (!o[k] && f[k]) o[k] = f[k];
    o.title = s(o.title, 120) || undefined; o.purpose = s(o.purpose, 80) || undefined; o.notes = s(o.notes, 1500) || undefined;
    o.passengers = Number(o.passengers) || null;
    return o;
  }).filter((o) => o.itinerary.length);
}
/** "5 x Full-size coach, 2 x Sprinter". nameOf(vehicle_id) gives a vehicle's name. */
export function busSummary(buses, nameOf = () => '') {
  const groups = new Map();
  for (const b of buses || []) { const name = (b.vehicle_id && nameOf(b.vehicle_id)) || 'Bus (type to be confirmed)'; groups.set(name, (groups.get(name) || 0) + 1); }
  return [...groups].map(([n, c]) => `${c} x ${n}`).join(', ');
}
/** The label for one bus: its own name, or "Bus 3", with the vehicle type. */
export const busLabel = (b, i, nameOf = () => '') => `${b.label || `Bus ${i + 1}`}${b.vehicle_id && nameOf(b.vehicle_id) ? ` (${nameOf(b.vehicle_id)})` : ''}`;

/** Build an itinerary from the old flat fields (pickup/dropoff/stops/times). */
export function fromLegacy({ pickup, dropoff, stops, depart_at, return_at, trip_type } = {}) {
  const out = [];
  if (pickup) out.push({ kind: 'pickup', address: pickup, time: depart_at });
  String(stops || '').split(/\n|;/).map((x) => x.trim()).filter(Boolean).forEach((a) => out.push({ kind: 'stop', address: a }));
  if (dropoff) out.push({ kind: 'dropoff', address: dropoff });
  if (return_at && trip_type !== 'one_way' && dropoff) out.push({ kind: 'return_pickup', address: dropoff, time: return_at });
  if (return_at && trip_type !== 'one_way' && pickup) out.push({ kind: 'dropoff', address: pickup });
  return normItinerary(out);
}

/** Flat fields derived from an itinerary, so older code paths (driver, emails, RFQs) keep working. */
export function summarize(it) {
  const pickups = it.filter((x) => x.kind === 'pickup');
  const drops = it.filter((x) => x.kind === 'dropoff');
  const first = pickups[0] || it.find((x) => x.kind !== 'start');
  // destination = the first drop-off after the first pickup (the outbound destination), not the final return drop
  const dest = drops[0] || it.filter((x) => x.kind !== 'start' && x.kind !== 'end').slice(-1)[0];
  return {
    pickup: first?.address || '',
    dropoff: dest?.address || '',
    stops: it.filter((x) => x.kind === 'stop').map((x) => x.address).join('\n'),
    depart_at: first?.time || '',
    return_at: it.find((x) => x.kind === 'return_pickup')?.time || '',
  };
}

/** The last drop-off address of the trip (the address the group ends at), or '' if there is none. */
export function finalDropoff(it) {
  const list = it || [];
  for (let i = list.length - 1; i >= 0; i--) if ((list[i].kind === 'dropoff' || list[i].kind === 'end') && list[i].address) return list[i].address;
  return '';
}
/** What a customer sees: no bus start/end rows, and the final drop-off (the last drop-off, or where the bus ends) is its own row, like a pickup. */
export function customerItinerary(it) {
  const all = it || [], list = all.filter((x) => x.kind !== 'start' && x.kind !== 'end');
  let k = -1;
  for (let i = all.length - 1; i >= 0; i--) if ((all[i].kind === 'dropoff' || all[i].kind === 'end') && all[i].address) { k = i; break; }
  if (k < 0) return list;
  const f = all[k];
  if (f.kind === 'dropoff') return list.map((x) => (x === f ? { ...x, kind: 'final' } : x));
  return [...list, { kind: 'final', address: f.address, time: f.time || '' }];
}
export const itineraryText = (it) => it.map((x, i) => `${i + 1}. ${KINDS[x.kind]}: ${x.address}${x.time ? ` @ ${x.time.replace('T', ' ')}` : ''}${x.wait_min ? ` (wait ${x.wait_min} min)` : ''}${x.pax ? ` · ${x.pax} pax` : ''}${x.note ? ` - ${x.note}` : ''}`).join('\n');

export function mapsDirUrl(it) {
  const pts = it.filter((x) => x.kind !== 'start' && x.kind !== 'end').map((x) => (x.lat && x.lng ? `${x.lat},${x.lng}` : x.address)).filter(Boolean);
  if (pts.length < 2) return pts[0] ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pts[0])}` : '';
  const q = (v) => encodeURIComponent(v);
  return `https://www.google.com/maps/dir/?api=1&origin=${q(pts[0])}&destination=${q(pts[pts.length - 1])}${pts.length > 2 ? `&waypoints=${pts.slice(1, -1).map(q).join('%7C')}` : ''}&travelmode=driving`;
}
export const mapsPlaceUrl = (x) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(x.lat && x.lng ? `${x.lat},${x.lng}` : x.address)}`;

/** Empty, unpriced line items for staff to price by hand. */
export function billableLines(it, { purpose } = {}) {
  const { pickup, dropoff } = summarize(it);
  const lines = [{ desc: `Charter${purpose ? ` - ${purpose}` : ''}: ${pickup || '?'} → ${dropoff || '?'}`, qty: 1, unit_cents: 0 }];
  let pk = 0, dr = 0;
  for (const x of it) {
    if (x.kind === 'pickup' && ++pk > 1) lines.push({ desc: `Additional pickup: ${x.address}`, qty: 1, unit_cents: 0 });
    else if (x.kind === 'stop') lines.push({ desc: `Additional stop: ${x.address}${x.wait_min ? ` (${x.wait_min} min wait)` : ''}`, qty: 1, unit_cents: 0 });
    else if (x.kind === 'dropoff' && ++dr > 1) lines.push({ desc: `Additional drop-off: ${x.address}`, qty: 1, unit_cents: 0 });
    else if (x.kind === 'return_pickup') lines.push({ desc: `Return pickup: ${x.address}`, qty: 1, unit_cents: 0 });
    else if (x.kind === 'start') lines.push({ desc: `Bus start / deadhead from: ${x.address}`, qty: 1, unit_cents: 0 });
    else if (x.kind === 'end') lines.push({ desc: `Bus end / deadhead to: ${x.address}`, qty: 1, unit_cents: 0 });
  }
  const wait = it.reduce((a, x) => a + (x.wait_min || 0), 0);
  if (wait) lines.push({ desc: `Waiting time (${wait} min total across stops)`, qty: 1, unit_cents: 0 });
  lines.push({ desc: 'Overtime / extra hours (if any)', qty: 0, unit_cents: 0 });
  return lines;
}

const BUS_CATEGORIES = new Set(['Coach Bus', 'Party Bus', 'Trolley', 'Executive Coach', 'Double Decker', 'Other']);
export const isBusCategory = (cat) => !cat || BUS_CATEGORIES.has(cat);

const p2 = (n) => String(n).padStart(2, '0');
const fmtNaive = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`; };
const toMs = (t) => Date.parse(t.slice(0, 16) + ':00Z');
/** Walk the route: arrival at each stop = previous departure + drive time; a stop with a set time holds the bus until then. */
export function planTimes(it, legs) {
  const stops = it.filter((x) => x.address || x.lat);
  if (!stops.length || !stops[0].time) return null;
  let dep = toMs(stops[0].time);
  const out = [{ arrive: fmtNaive(dep), depart: fmtNaive(dep + (stops[0].wait_min || 0) * 60000), late: false }];
  dep += (stops[0].wait_min || 0) * 60000;
  for (let i = 1; i < stops.length; i++) {
    const arrive = dep + (legs[i - 1]?.minutes || 0) * 60000;
    const set = stops[i].time ? toMs(stops[i].time) : null;
    const leave = Math.max(arrive, set || 0) + (stops[i].wait_min || 0) * 60000;
    out.push({ arrive: fmtNaive(arrive), depart: fmtNaive(leave), late: !!(set && arrive > set) });
    dep = leave;
  }
  return out;
}

const hx = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const KIND_COLOR = { start: '#6b7c88', pickup: '#5d8a12', stop: '#0078c0', dropoff: '#10222f', return_pickup: '#b36b00', end: '#6b7c88' };
/** Email-safe itinerary list: numbered badge, stop type, address, then time and wait. fmt turns "YYYY-MM-DDTHH:mm" into readable text. */
export function itineraryHtml(itAll, fmt = (t) => t, { buses = [], nameOf = () => '' } = {}) {
  const it = customerItinerary(itAll);
  const lab = (id) => { const i = buses.findIndex((b) => b.id === id); return i < 0 ? '' : busLabel(buses[i], i, nameOf); };
  const rows = it.map((x, i) => {
    const last = i === it.length - 1, c = KIND_COLOR[x.kind === 'final' ? 'dropoff' : x.kind] || '#0078c0';
    const meta = [x.time ? fmt(x.time) : '', x.wait_min ? `waits ${x.wait_min} min` : '', x.pax ? `${x.pax} passengers` : '', buses.length > 1 && x.bus_ids?.length ? `served by ${x.bus_ids.map(lab).filter(Boolean).map(hx).join(', ')}` : ''].filter(Boolean).join(' &nbsp;&middot;&nbsp; ');
    return `<tr><td width="40" valign="top" align="center" style="padding:0 0 0 0"><table cellpadding="0" cellspacing="0" role="presentation"><tr><td align="center" width="28" height="28" style="width:28px;height:28px;border-radius:14px;background:${c};color:#ffffff;font:bold 13px Arial,Helvetica,sans-serif;line-height:28px">${i + 1}</td></tr></table></td>
<td valign="top" style="padding:0 0 ${last ? 0 : 16}px 8px;border-left:0"><div style="font:bold 11px Arial,Helvetica,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:${c}">${hx(x.kind === 'final' ? 'Final drop-off' : KINDS[x.kind] || 'Stop')}</div><div style="font:bold 15px Arial,Helvetica,sans-serif;color:#10222f;margin:2px 0">${hx(x.address)}</div>${meta ? `<div style="font:13px Arial,Helvetica,sans-serif;color:#4d6270">${meta}</div>` : ''}${x.note ? `<div style="font:italic 13px Arial,Helvetica,sans-serif;color:#4d6270;margin-top:2px">${hx(x.note)}</div>` : ''}</td></tr>`;
  }).join('');
  return itinTable(rows);
}
function itinTable(rows) {
  return `<table cellpadding="0" cellspacing="0" role="presentation" width="100%" style="margin:6px 0 4px;background:#f5f8fa;border:1px solid #dfe8ee;border-radius:8px"><tr><td style="padding:16px 16px 14px"><table cellpadding="0" cellspacing="0" role="presentation" width="100%">${rows}</table></td></tr></table>`;
}
