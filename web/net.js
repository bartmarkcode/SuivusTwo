/** Fehler mit einer Meldung, die direkt in der Oberfläche angezeigt werden kann. */
export class AppError extends Error {}

export const isAbort = (e) => e && e.name === "AbortError";

const abortError = () => new DOMException("Abgebrochen", "AbortError");

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const stop = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** fetch mit Zeitlimit. Liefert auch bei Fehlerstatus ein Ergebnis und wirft nur, wenn gar keine Antwort kommt. */
export async function request(url, { method = "GET", headers = {}, body, signal, timeout = 30000 } = {}) {
  if (signal?.aborted) throw abortError();
  const own = new AbortController();
  const stop = () => own.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, timeout);
  const host = new URL(url).host;
  try {
    const res = await fetch(url, { method, headers, body, signal: own.signal, credentials: "omit", referrerPolicy: "no-referrer" });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keine JSON-Antwort */ }
    return { status: res.status, ok: res.ok, json, text, retryAfter: Number(res.headers.get("Retry-After")) || 0 };
  } catch (e) {
    if (signal?.aborted) throw abortError();
    if (isAbort(e)) throw new AppError(`${host} antwortet nicht. Versuche es gleich noch einmal.`);
    throw new AppError(`Keine Verbindung zu ${host}. Prüfe deine Internetverbindung und versuche es noch einmal.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** Lässt höchstens `max` Aufgaben gleichzeitig laufen. */
export function limiter(max) {
  let active = 0;
  const waiting = [];
  return async (task) => {
    if (active >= max) await new Promise((r) => waiting.push(r));
    else active++;
    try { return await task(); }
    finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  };
}
