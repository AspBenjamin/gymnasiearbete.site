const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat('sv-SE');
const rateNumber = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium' });
const clock = new Intl.DateTimeFormat('sv-SE', { timeStyle: 'medium' });
const countryNames = new Intl.DisplayNames(['sv-SE'], { type: 'region' });
const stateLabel = { up: 'I drift', down: 'Otillgänglig', pending: 'Kontrollerar' };
const svgNamespace = 'http://www.w3.org/2000/svg';
let geoFormLoaded = false;
let refreshTimer;
let refreshId = 0;
const intervals = {
  1000: 'sekund', 5000: '5 sekunder', 30000: '30 sekunder', 300000: '5 minuter',
  600000: '10 minuter', 1800000: '30 minuter', 3600000: 'timme', 86400000: 'dygn'
};
const intervalLabel = ms => intervals[ms] ??
  (ms >= 86_400_000 ? `${number.format(ms / 86_400_000)} dygn` : `${number.format(ms / 3_600_000)} timmar`);
const historyFields = ['requests', 'pageViews', 'limited', 'errors', 'aiRequests', 'crawlerRequests'];

function renderGraph(history, intervalMs, windowMs, series, { rangeId, windowEnd } = {}) {
  const end = windowEnd ?? history.at(-1)?.time;
  const max = Math.max(1, ...history.flatMap(sample => series.map(([, key]) => sample[key])));
  const x = time => Math.max(0, 480 * (1 - (end - time) / windowMs));
  for (const [id, key] of series) {
    const segments = history.map((sample, index) => {
      const bucketEnd = windowEnd === undefined ? sample.time : Math.ceil(sample.time / intervalMs) * intervalMs;
      const start = bucketEnd - intervalMs;
      const right = x(sample.time);
      const y = 100 - 95 * sample[key] / max;
      if (history[index - 1]?.time !== start) {
        return `M ${x(start)} ${y} H ${right}`;
      }
      return `V ${y} H ${right}`;
    });
    byId(id).setAttribute('d', segments.join(' '));
  }
  if (rangeId) {
    const format = windowMs >= 86_400_000 ? dateTime : clock;
    byId(rangeId).textContent = history.length
      ? `${format.format(end - windowMs)}–${format.format(end)} · Skala 0–${number.format(max)} per ${intervalLabel(intervalMs)}`
      : 'Samlar in trafikdata.';
  }
}

function renderHistory(history, intervalMs, windowMs) {
  const peak = Math.max(0, ...history.map(sample => sample.requests));
  const limited = history.reduce((sum, sample) => sum + sample.limited, 0);
  const interval = intervalLabel(intervalMs);
  const format = windowMs >= 86_400_000 ? dateTime : clock;
  byId('history-caption').textContent = `Anrop per ${interval}`;
  byId('history-summary').textContent = history.length
    ? `Som mest ${number.format(peak)} anrop per ${interval} och totalt ${number.format(limited)} begränsade anrop under perioden.`
    : 'Samlar in trafikdata.';
  for (const key of historyFields) {
    byId(key).textContent = number.format(history.reduce((sum, sample) => sum + sample[key], 0));
  }
  const rows = history.slice().reverse().map(sample => {
    const row = document.createElement('tr');
    row.insertCell().textContent = format.format(sample.time);
    for (const key of historyFields) row.insertCell().textContent = number.format(sample[key]);
    return row;
  });
  byId('history').replaceChildren(...rows);
}

function simulateDdos() {
  // Simuleringen ritar exempeldata direkt i panelen.
  const requestsPerSecond = [4, 12, 30, 75, 170, 380, 740, 1050, 1150, 880,
    960, 690, 540, 330, 150, 75, 30, 15, 8, 4];
  const samples = [];
  const started = Date.now();
  const button = byId('fake-ddos');
  const status = byId('simulation-status');
  let total = 0;
  button.disabled = true;
  byId('simulation').hidden = false;
  byId('simulation-total').textContent = '0';
  byId('simulation-line').setAttribute('d', '');
  status.textContent = 'Simuleringen körs …';
  const timer = setInterval(() => {
    const requests = requestsPerSecond[samples.length];
    total += requests;
    samples.push({ time: started + (samples.length + 1) * 1000, requests });
    byId('simulation-total').textContent = number.format(total);
    renderGraph(samples, 1000, requestsPerSecond.length * 1000, [['simulation-line', 'requests']]);
    if (samples.length === requestsPerSecond.length) {
      clearInterval(timer);
      button.disabled = false;
      status.textContent = 'Simuleringen är klar.';
    }
  }, 1000);
}

function renderLocations(locations, unknownLocation, locationDatabase) {
  const sorted = locations.slice().sort((a, b) => b.count - a.count);
  const labels = sorted.map(({ country, count }) => `${countryNames.of(country)}: ${number.format(count)}`);
  const points = sorted.map(({ longitude, latitude, count }, index) => {
    const circle = document.createElementNS(svgNamespace, 'circle');
    circle.setAttribute('cx', longitude + 180);
    circle.setAttribute('cy', 90 - latitude);
    circle.setAttribute('r', Math.min(8, 2 + Math.log2(count)));
    circle.setAttribute('fill', '#874900');
    circle.setAttribute('stroke', 'white');
    circle.setAttribute('stroke-width', '0.5');
    const title = document.createElementNS(svgNamespace, 'title');
    title.textContent = labels[index];
    circle.append(title);
    return circle;
  });
  byId('map-points').replaceChildren(...points);
  const rows = labels.length ? labels : ['Inga länder registrerade.'];
  byId('location-list').replaceChildren(...rows.map(label => {
    const row = document.createElement('li');
    row.textContent = label;
    return row;
  }));
  byId('location-summary').textContent = locationDatabase
    ? `${number.format(locations.length)} länder · ${number.format(unknownLocation)} sidvisningar utan plats, till exempel localhost.`
    : 'IP-databasen saknas. Kör npm run update-geoip och starta om proxyn.';
}

function renderDdos(ddos, locationDatabase) {
  byId('ddos-state').textContent = ddos.enabled ? 'På' : 'Av';
  byId('ddos-enable').disabled = ddos.enabled;
  byId('ddos-disable').disabled = !ddos.enabled;
  byId('ddos-approved').textContent = number.format(ddos.approvedRequests);
  byId('ddos-blocked').textContent = number.format(ddos.blockedRequests);
  const { mode, countries, allowUnknown } = ddos.geography;
  if (!geoFormLoaded) {
    byId('geo-mode').value = mode;
    byId('geo-countries').value = countries.join(', ');
    byId('geo-unknown').checked = allowUnknown;
    byId('geo-form').disabled = false;
    geoFormLoaded = true;
  }
  if (!locationDatabase) {
    byId('geo-status').textContent = 'IP-databasen saknas. Kör npm run update-geoip och starta om proxyn.';
  } else if (mode === 'off') {
    byId('geo-status').textContent = 'Sparat landsfilter är av.';
  } else {
    const rule = mode === 'allow' ? 'Tillåt bara' : 'Blockera';
    const unknown = allowUnknown ? 'tillåts' : 'blockeras';
    byId('geo-status').textContent = `${rule} ${countries.join(', ')} i DDoS-läge. Anrop utan känt land ${unknown}.`;
  }
}

function renderResponseTimes({ count, maxSamples, windowMs, medianMs, p95Ms }) {
  byId('response-times').textContent = count
    ? `Svarstid till svarshuvuden · Median ${number.format(medianMs)} ms · p95 ${number.format(p95Ms)} ms`
    : 'Svarstid · Väntar på det första backendanropet';
  byId('response-time-window').textContent =
    `${number.format(count)} mätningar de senaste ${windowMs / 60_000} minuterna · högst ${number.format(maxSamples)}`;
}

function renderDdosObservation({ rate, threshold, elevated, events }) {
  const thresholdText = `Tröskel ${number.format(threshold)} anrop/s`;
  const state = elevated ? 'Förhöjd trafik' : 'Normal trafik';
  byId('ddos-observation').textContent = rate === null
    ? `Väntar på första trafikmätningen · ${thresholdText}`
    : `${state} · ${rateNumber.format(rate)} anrop/s · ${thresholdText}`;
  if (!events.length) return;

  const rows = events.map(event => {
    const row = document.createElement('li');
    const message = event.elevated ? 'Skulle aktivera DDoS-skyddet' : 'Tillbaka på normal nivå';
    row.textContent = `${dateTime.format(event.time)} · ${message} · ${rateNumber.format(event.rate)} anrop/s`;
    return row;
  });
  byId('ddos-observation-events').replaceChildren(...rows);
}

function render(data) {
  const { health, active, started, history, events, intervalMs, windowMs, windowEnd, storageError,
    aiActivity, crawlerActivity, locations, unknownLocation, locationDatabase, ddos, responseTimes, ddosObservation } = data;
  byId('health').textContent = stateLabel[health.state];
  const latency = byId('latency');
  if (!health.checkedAt) {
    latency.textContent = 'Väntar på hälsokontroll';
  } else if (health.status === null) {
    latency.textContent = 'Ingen kontakt med backend';
  } else {
    latency.textContent = `HTTP ${health.status} · ${health.latencyMs} ms`;
  }
  renderResponseTimes(responseTimes);
  byId('active').textContent = number.format(active);
  byId('history-storage').hidden = !storageError;
  renderGraph(history, intervalMs, windowMs, [['request-line', 'requests']], { rangeId: 'traffic-range', windowEnd });
  renderGraph(history, intervalMs, windowMs,
    [['crawler-line', 'crawlerRequests'], ['ai-request-line', 'aiRequests']], { rangeId: 'bot-range', windowEnd });
  renderHistory(history, intervalMs, windowMs);
  renderLocations(locations, unknownLocation, locationDatabase);
  renderDdos(ddos, locationDatabase);
  renderDdosObservation(ddosObservation);
  const botActivity = [...aiActivity, ...crawlerActivity];
  if (botActivity.length) {
    const rows = botActivity.sort((a, b) => b.lastSeen - a.lastSeen).map(agent => {
      const row = document.createElement('li');
      const time = document.createElement('time');
      time.dateTime = new Date(agent.lastSeen).toISOString();
      time.textContent = dateTime.format(agent.lastSeen);
      row.append(`${agent.name} (${agent.purpose.toLowerCase()}), ${number.format(agent.count)} anrop. Senast `, time);
      return row;
    });
    byId('bot-activity').replaceChildren(...rows);
  }
  if (events.length) {
    const rows = events.map(event => {
      const row = document.createElement('li');
      const time = document.createElement('time');
      time.dateTime = new Date(event.checkedAt).toISOString();
      time.textContent = dateTime.format(event.checkedAt);
      row.append(`${stateLabel[event.state]} · `, time);
      return row;
    });
    byId('events').replaceChildren(...rows);
  }
  const minutes = Math.max(0, Math.floor((Date.now() - started) / 60000));
  byId('uptime').textContent = `Drifttid · ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  byId('updated').textContent = `Senaste uppdatering · ${dateTime.format(Date.now())}`;
}

async function refresh() {
  clearTimeout(refreshTimer);
  const id = ++refreshId;
  const period = byId('traffic-period').value;
  const connection = byId('connection');
  try {
    const response = await fetch(`/api/status?period=${encodeURIComponent(period)}`, {
      cache: 'no-store', signal: AbortSignal.timeout(4500)
    });
    if (!response.ok) throw new Error('Status unavailable');
    const data = await response.json();
    if (id !== refreshId) return;
    render(data);
    connection.hidden = true;
  } catch {
    if (id === refreshId) connection.hidden = false;
  } finally {
    if (id === refreshId) refreshTimer = setTimeout(refresh, 5000);
  }
}

byId('fake-ddos').addEventListener('click', simulateDdos);
byId('traffic-period').addEventListener('change', refresh);
void refresh();
