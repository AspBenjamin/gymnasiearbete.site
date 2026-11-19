export function createDdosObserver(threshold) {
  const events = [];
  let rate = null;
  let elevated = false;
  let consecutive = 0;

  return {
    observe(requestsPerSecond, time) {
      rate = requestsPerSecond;
      // En lägre gräns på vägen ner gör läget stabilare.
      const thresholdReached = elevated ? rate < threshold / 2 : rate >= threshold;
      consecutive = thresholdReached ? consecutive + 1 : 0;
      const neededSamples = elevated ? 3 : 2;
      if (consecutive < neededSamples) return;

      elevated = !elevated;
      consecutive = 0;
      const event = { time, elevated, rate, threshold };
      events.unshift(event);
      if (events.length > 10) events.pop();
      console.info(JSON.stringify({ event: 'ddos_observation', ...event }));
    },
    snapshot() {
      return { threshold, rate, elevated, events };
    }
  };
}
