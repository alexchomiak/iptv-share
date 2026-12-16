import { useCallback, useEffect, useState } from "react";
import { newestSportsSummary } from "../../lib/liveState.js";

export default function useSportsSummary(url, eventId) {
  const [state, setState] = useState(null);

  const acceptUpdate = useCallback((payload) => {
    if (!url || !payload?.summary || (payload.eventId != null && payload.eventId !== eventId)) return;
    setState(current => ({
      url,
      summary: newestSportsSummary(current?.url === url ? current.summary : null, {
        ...payload.summary,
        refreshSeconds: payload.refreshSeconds,
        realtime: payload.realtime ?? Boolean(payload.source?.startsWith("fastcast")),
        realtimeStatus: payload.realtimeStatus || payload.source,
        fetchedAt: payload.fetchedAt,
        spoilerDelaySeconds: payload.spoilerDelaySeconds,
      }),
      message: "",
    }));
  }, [url, eventId]);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let timer;

    async function poll() {
      let delay = 30;
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        const payload = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) throw new Error(payload.error || "Live sports data unavailable.");
        if (payload.summary) {
          acceptUpdate(payload);
        } else {
          const message = payload.reason === "Waiting for spoiler delay"
            ? `Live stats are delayed ${payload.spoilerDelaySeconds} seconds to avoid spoilers.`
            : "Waiting for live stats…";
          setState(current => ({ url, summary: current?.url === url ? current.summary : null, message }));
        }
        delay = Math.max(1, Number(payload.pollAfterSeconds) || delay);
      } catch {
        if (controller.signal.aborted) return;
        setState(current => ({
          url, summary: current?.url === url ? current.summary : null,
          message: "Could not refresh live stats. Retrying…",
        }));
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, delay * 1000);
    }

    poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, acceptUpdate]);

  return {
    sportsSummary: state?.url === url ? state.summary : null,
    acceptUpdate,
    sportsMessage: state?.url === url ? state.message : "",
  };
}
