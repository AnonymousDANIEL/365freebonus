/** Notifications signal a committed change. The browser reads records only through the normal scoped API. */
export type WithdrawalChange = { brandSlug: string; publicChanged: boolean; adminChanged: boolean };
type Scope = { view: "public"; brandSlug?: string } | { view: "admin" };
type Listener = { scope: Scope; notify: () => void };
type Hub = { listeners: Set<Listener>; changed: Set<string>; adminChanged: boolean; timer?: ReturnType<typeof setTimeout> };
type StopSignal = "SIGTERM" | "SIGINT";
type Shutdown = { streams: Set<() => void>; stop: () => void; armed: StopSignal[]; draining: boolean };
const runtime = globalThis as typeof globalThis & { __withdrawalEventHub?: Hub; __withdrawalStreamShutdown?: Shutdown };

function shutdownState() {
  if (!runtime.__withdrawalStreamShutdown) {
    const state: Shutdown = { streams: new Set(), armed: [], draining: false, stop() {
      state.draining = true;
      for (const finish of [...state.streams]) finish();
    } };
    runtime.__withdrawalStreamShutdown = state;
  }
  return runtime.__withdrawalStreamShutdown;
}

function trackStream(finish: () => void) {
  const state = shutdownState();
  if (!state.streams.size) {
    // Next waits for ongoing HTTP responses in its shutdown handler. Drain live responses
    // before that handler runs. Never replace a signal's default action on bare Node.
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      if (process.listenerCount(signal) > 0) {
        process.prependListener(signal, state.stop);
        state.armed.push(signal);
      }
    }
  }
  state.streams.add(finish);
  return () => {
    state.streams.delete(finish);
    if (!state.streams.size) {
      for (const signal of state.armed) process.removeListener(signal, state.stop);
      state.armed = [];
    }
  };
}
function hub(): Hub {
  // The worker, route bundles and admin actions must use the same process-wide hub.
  return runtime.__withdrawalEventHub ??= { listeners: new Set(), changed: new Set(), adminChanged: false };
}

export function publishWithdrawalChange(change: WithdrawalChange) {
  const h = hub();
  if (!h.listeners.size || (!change.publicChanged && !change.adminChanged)) return;
  if (change.publicChanged) h.changed.add(change.brandSlug);
  if (change.adminChanged) h.adminChanged = true;
  if (h.timer) return;
  h.timer = setTimeout(() => {
    h.timer = undefined;
    const brands = h.changed, admin = h.adminChanged;
    h.changed = new Set(); h.adminChanged = false;
    for (const { scope, notify } of h.listeners) {
      const relevant = scope.view === "admin" ? admin
        : scope.brandSlug ? brands.has(scope.brandSlug) || brands.has("*") : brands.size > 0;
      if (relevant) { try { notify(); } catch { /* One disconnected client must not affect others. */ } }
    }
  }, 200);
  h.timer.unref?.();
}

export function subscribeWithdrawalChanges(scope: Scope, notify: () => void) {
  const h = hub(), listener = { scope, notify };
  h.listeners.add(listener);
  return () => {
    h.listeners.delete(listener);
    if (!h.listeners.size) {
      clearTimeout(h.timer);
      h.timer = undefined; h.changed.clear(); h.adminChanged = false;
    }
  };
}

const encoder = new TextEncoder();
const ready = encoder.encode("retry: 3000\nevent: ready\ndata: {}\n\n");
const change = encoder.encode("event: change\ndata: {}\n\n");
const heartbeat = encoder.encode(": keep-alive\n\n");

export function withdrawalStreamOriginAllowed(request: Request) {
  // Browsers set this independently of application-supplied headers. No CORS access is granted.
  const site = request.headers.get("sec-fetch-site");
  return site !== "cross-site" && site !== "same-site";
}

export function openWithdrawalEvents(request: Request, scope: Scope, stillAuthorized?: () => boolean): Response {
  const headers = { "Cache-Control": "private, no-cache, no-store, no-transform" };
  if (!withdrawalStreamOriginAllowed(request)) return new Response(null, { status: 403, headers });
  const h = hub();
  let count = 0;
  for (const listener of h.listeners) if (listener.scope.view === scope.view) count++;
  // Reserve admin capacity independently. Reconnect reconciles current state without storing a backlog per tab.
  if (shutdownState().draining || count >= (scope.view === "admin" ? 64 : 2048)) {
    return new Response(null, { status: 503, headers: { ...headers, "Retry-After": "5" } });
  }
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false, remove = () => {}, untrack = () => {};
      let keepAlive: ReturnType<typeof setInterval> | undefined, renewal: ReturnType<typeof setTimeout> | undefined;
      finish = () => {
        if (closed) return;
        closed = true; remove(); untrack(); clearInterval(keepAlive); clearTimeout(renewal);
        request.signal.removeEventListener("abort", finish);
        try { controller.close(); } catch { /* Already cancelled by the HTTP consumer. */ }
      };
      function send(bytes: Uint8Array, checkAuth = false) {
        if (closed) return;
        try {
          if ((checkAuth && stillAuthorized && !stillAuthorized()) || (controller.desiredSize ?? 0) <= 0) {
            finish(); return;
          }
          controller.enqueue(bytes);
        } catch { finish(); }
      }
      if (request.signal.aborted) { finish(); return; }
      untrack = trackStream(finish);
      request.signal.addEventListener("abort", finish, { once: true });
      remove = subscribeWithdrawalChanges(scope, () => send(change, true));
      // A proxy heartbeat is an SSE comment: the browser does no work and reads no snapshot.
      keepAlive = setInterval(() => send(heartbeat), 20_000);
      keepAlive.unref?.();
      if (scope.view === "admin") {
        renewal = setTimeout(finish, 30 * 60_000);
        renewal.unref?.();
      }
      send(ready);
    },
    cancel() { finish(); },
  }, { highWaterMark: 4 });
  return new Response(body, { headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" } });
}
