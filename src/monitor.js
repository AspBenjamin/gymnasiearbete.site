import { performance } from 'node:perf_hooks';
import { createDdosObserver } from './ddos-observer.js';
import { findCountry, locationDatabase } from './locations.js';
import { createResponseTimes } from './response-times.js';
import { createTrafficHistory, sampleInterval } from './traffic-history.js';

const agents = new Map([
  ['GPTBot', 'Modellträning'],
  ['OAI-SearchBot', 'Sökindex'],
  ['ChatGPT-User', 'Hämtning på användarens begäran'],
  ['ClaudeBot', 'Modellträning'],
  ['Claude-SearchBot', 'Sökindex'],
  ['Claude-User', 'Hämtning på användarens begäran'],
  ['PerplexityBot', 'Sökindex'],
  ['Perplexity-User', 'Hämtning på användarens begäran'],
  ['Googlebot', 'Sökindex', 'crawler'],
  ['Googlebot-Image', 'Bildindex', 'crawler'],
  ['Googlebot-News', 'Nyhetsindex', 'crawler'],
  ['bingbot', 'Sökindex', 'crawler'],
  ['DuckDuckBot', 'Sökindex', 'crawler'],
  ['CCBot', 'Webbarkiv', 'crawler']
].map(([name, purpose, type = 'ai']) => [name.toLowerCase(), { name, purpose, type }]));
const agentPattern = new RegExp(
  `(?:^|[\\s(;])(${[...agents.keys()].join('|')})(?=[/\\s;)]|$)`, 'i'
);

export function createMonitor(target, healthPath, observationRate) {
  const started = Date.now();
  const totals = { requests: 0, limited: 0, errors: 0, pageViews: 0, aiRequests: 0, crawlerRequests: 0 };
  const trafficHistory = createTrafficHistory();
  const observer = createDdosObserver(observationRate);
  const responseTimes = createResponseTimes();
  const events = [];
  const aiActivity = new Map();
  const crawlerActivity = new Map();
  const countries = new Map();
  let unknownLocation = 0;
  let previous = { ...totals };
  let previousSampleAt = performance.now();
  let health = { state: 'pending' };

  async function probe() {
    const start = performance.now();
    let status = null;
    try {
      const response = await fetch(new URL(healthPath, target), {
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(2500)
      });
      status = response.status;
      await response.body?.cancel();
    } catch {
      // status blir kvar som null om backenden aldrig svarar.
    }
    const state = status >= 200 && status < 300 ? 'up' : 'down';
    const checkedAt = Date.now();
    health = { state, status, checkedAt, latencyMs: Math.round(performance.now() - start) };
    if (events[0]?.state !== state) {
      events.unshift(health);
      if (events.length > 10) events.pop();
    }
  }

  void probe();
  const probeTimer = setInterval(probe, 10_000).unref();
  function sampleTraffic(onlyChanged = false) {
    if (onlyChanged && Object.keys(totals).every(key => totals[key] === previous[key])) return;
    // Spara det som hänt sedan förra mätningen så att grafen visar trafik per intervall.
    const sample = {
      time: Date.now(),
      requests: totals.requests - previous.requests,
      limited: totals.limited - previous.limited,
      errors: totals.errors - previous.errors,
      pageViews: totals.pageViews - previous.pageViews,
      aiRequests: totals.aiRequests - previous.aiRequests,
      crawlerRequests: totals.crawlerRequests - previous.crawlerRequests
    };
    if (!onlyChanged) {
      const sampledAt = performance.now();
      observer.observe(sample.requests * 1000 / (sampledAt - previousSampleAt), sample.time);
      previousSampleAt = sampledAt;
    }
    trafficHistory.append(sample);
    previous = { ...totals };
  }
  const timer = setInterval(sampleTraffic, sampleInterval);
  timer.unref();

  return {
    totals,
    recordResponseTime: responseTimes.record,
    recordRequest(req) {
      totals.requests++;
      const userAgent = req.headers['user-agent'] ?? '';
      const agent = agentPattern.exec(userAgent)?.[1];
      if (agent) {
        const { name, purpose, type } = agents.get(agent.toLowerCase());
        const activity = type === 'ai' ? aiActivity : crawlerActivity;
        const key = type === 'ai' ? 'aiRequests' : 'crawlerRequests';
        totals[key]++;
        const count = (activity.get(name)?.count ?? 0) + 1;
        activity.set(name, { name, purpose, count, lastSeen: Date.now() });
        return false;
      }

      if (req.method !== 'GET') return false;
      const purpose = req.headers['sec-purpose'] ?? req.headers.purpose ?? '';
      if (/\b(?:prefetch|prerender)\b/i.test(purpose)) return false;
      const destination = req.headers['sec-fetch-dest'];
      return destination
        ? destination === 'document'
        : /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(req.headers.accept ?? '');
    },
    recordPageView(ip) {
      totals.pageViews++;
      const location = findCountry(ip);
      if (!location) {
        unknownLocation++;
        return;
      }
      const count = (countries.get(location.country)?.count ?? 0) + 1;
      countries.set(location.country, { ...location, count });
    },
    get ready() { return health.state === 'up'; },
    stop() {
      clearInterval(probeTimer);
      clearInterval(timer);
      sampleTraffic(true);
    },
    snapshot(active, period) {
      return {
        started, totals, active, health, events, ...trafficHistory.snapshot(period),
        responseTimes: responseTimes.snapshot(), ddosObservation: observer.snapshot(),
        aiActivity: [...aiActivity.values()], crawlerActivity: [...crawlerActivity.values()],
        locations: [...countries.values()], unknownLocation, locationDatabase
      };
    }
  };
}
