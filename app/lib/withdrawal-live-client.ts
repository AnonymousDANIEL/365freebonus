// The stream carries invalidations only. Re-read the snapshot after subscribing,
// so a reconnect also catches every change that occurred while disconnected.
export type WithdrawalLiveState = "connecting" | "live" | "reconnecting" | "fallback";

export function subscribeWithdrawalChanges(url: string, read: (signal: AbortSignal) => Promise<void>,
  onState?: (state: WithdrawalLiveState) => void): () => void {
  let stopped = false, dirty = false, lastStart = -Infinity;
  let retryDelay = 1_000, reconnectDelay = 2_000;
  let stream: EventSource | undefined, pending: AbortController | undefined;
  let readTimer: number | undefined, deadline: number | undefined, openDeadline: number | undefined;
  let reconnectTimer: number | undefined, fallbackTimer: number | undefined;
  const active = () => !stopped && !document.hidden;
  const state = (value: WithdrawalLiveState) => { if (active()) onState?.(value); };

  function queue(delay = 100) {
    if (!active()) return;
    dirty = true;
    if (pending || readTimer !== undefined) return;
    readTimer = window.setTimeout(run, Math.max(delay, lastStart + 750 - Date.now()));
  }
  async function run() {
    readTimer = undefined;
    if (!active() || pending || !dirty) return;
    const request = new AbortController();
    pending = request; dirty = false; lastStart = Date.now();
    deadline = window.setTimeout(() => request.abort(), 15_000);
    let delay = 0;
    try {
      await read(request.signal);
      retryDelay = 1_000;
    } catch {
      if (pending === request && active()) {
        dirty = true; delay = retryDelay; retryDelay = Math.min(30_000, retryDelay * 2);
      }
    } finally {
      if (pending === request) {
        window.clearTimeout(deadline); pending = undefined;
        if (dirty) queue(delay);
      }
    }
  }
  function closeStream() {
    window.clearTimeout(openDeadline); window.clearTimeout(reconnectTimer);
    stream?.close(); stream = undefined;
  }
  function fallback() {
    if (fallbackTimer !== undefined || !active()) return;
    // HTTP fallback is only active when the transport is unavailable.
    queue(0);
    fallbackTimer = window.setInterval(() => queue(0), 30_000);
  }
  function clearFallback() {
    window.clearInterval(fallbackTimer); fallbackTimer = undefined;
  }
  function reconnect() {
    if (!active()) return;
    closeStream(); state("reconnecting"); fallback();
    reconnectTimer = window.setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(60_000, reconnectDelay * 2);
  }
  function connect() {
    if (!active()) return;
    closeStream();
    if (typeof window.EventSource !== "function") { state("fallback"); fallback(); return; }
    let source: EventSource;
    try { source = new window.EventSource(url); }
    catch { reconnect(); return; }
    stream = source;
    openDeadline = window.setTimeout(() => { if (stream === source) reconnect(); }, 12_000);
    source.addEventListener("ready", () => {
      if (stream !== source || !active()) return;
      window.clearTimeout(openDeadline); clearFallback(); reconnectDelay = 2_000;
      state("live"); queue(0);
    });
    source.addEventListener("change", () => { if (stream === source) queue(); });
    source.onerror = () => { if (stream === source) reconnect(); };
  }
  function pause() {
    closeStream(); clearFallback(); window.clearTimeout(readTimer); readTimer = undefined;
    window.clearTimeout(deadline); pending?.abort(); pending = undefined; dirty = false;
  }
  function resume() {
    pause(); lastStart = -Infinity; retryDelay = 1_000; reconnectDelay = 2_000;
    if (active()) { state("connecting"); connect(); }
  }
  function online() { if (!stream || stream.readyState !== 1) resume(); }
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", online);
  resume();
  return () => {
    stopped = true; pause();
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("online", online);
  };
}
