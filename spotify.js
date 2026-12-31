import { AppError, request, sleep } from "./net.js";

export class LoginRequired extends AppError {}

const API = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const COVER_SCOPE = "ugc-image-upload";
const SCOPES = "playlist-modify-private playlist-modify-public " + COVER_SCOPE;
const KEY = "suivustwo.";

export const isClientId = (s) => /^[0-9a-f]{32}$/i.test(s ?? "");

const read = (name) => { try { return JSON.parse(localStorage.getItem(KEY + name)); } catch { return null; } };
const write = (name, value) => localStorage.setItem(KEY + name, JSON.stringify(value));
const remove = (name) => localStorage.removeItem(KEY + name);

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = (n) => base64url(crypto.getRandomValues(new Uint8Array(n)));

export async function challenge(verifier) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

// ---------- Links ----------

const ID = "([A-Za-z0-9]{22})(?![A-Za-z0-9])";
const TRACK_LINK = new RegExp(`(?:^|\\s)(?:https?://)?(?:open|play)\\.spotify\\.com/(?:intl-[a-z-]+/)?(?:embed/)?track/${ID}`, "i");
const TRACK_URI = new RegExp(`(?:^|\\s)spotify:track:${ID}`);
const SHORT_LINK = /(?:^|\s)(?:https?:\/\/)?((?:spotify\.link|spotify\.app\.link)\/[A-Za-z0-9_-]+)/i;

/** Findet einen Songlink, auch mitten in geteiltem Text. */
export function parseTrackId(text) {
  const m = TRACK_LINK.exec(text ?? "") ?? TRACK_URI.exec(text ?? "");
  return m ? m[1] : null;
}

/** Sieht der Text nach einem Songlink aus? Kurzlinks können sich beim Auflösen noch als etwas anderes herausstellen. */
export const isSongLink = (text) => parseTrackId(text) !== null || SHORT_LINK.test(text ?? "");

export async function resolveTrackId(text, signal) {
  const id = parseTrackId(text);
  if (id) return id;
  const short = SHORT_LINK.exec(text ?? "");
  if (short) {
    const r = await request("https://open.spotify.com/oembed?url=" + encodeURIComponent("https://" + short[1]), { signal }).catch((e) => {
      if (e instanceof AppError) return null;
      throw e;
    });
    const m = /\/embed\/track\/([A-Za-z0-9]{22})/.exec(r?.json?.iframe_url ?? r?.json?.html ?? "");
    if (m) return m[1];
    throw new AppError("Dieser Kurzlink lässt sich hier nicht auflösen. Öffne ihn in Spotify und kopiere dort den Songlink noch einmal.");
  }
  if (/spotify\.com\/.*(album|playlist|artist|episode|show)\/|spotify:(album|playlist|artist|episode|show):/i.test(text))
    throw new AppError("Das ist kein Link zu einem einzelnen Song. Tippe in Spotify beim Song auf „…“, dann „Teilen“ und „Link kopieren“.");
  throw new AppError("Das ist kein Spotify-Songlink. Er sieht so aus: https://open.spotify.com/track/…");
}

function toSong(t) {
  const images = t?.album?.images ?? []; // absteigend nach Größe
  return {
    id: t?.id ?? "", uri: t?.uri ?? "", title: t?.name ?? "",
    artists: (t?.artists ?? []).map((a) => a.name).filter(Boolean),
    isrc: t?.external_ids?.isrc ?? "", durationMs: t?.duration_ms ?? 0,
    cover: images.at(-1)?.url ?? "", largeCover: (images.at(-2) ?? images[0])?.url ?? "", fullCover: images[0]?.url ?? "",
  };
}

export class Spotify {
  constructor(presetClientId, redirectUri) {
    this.preset = isClientId(presetClientId) ? presetClientId : "";
    this.redirectUri = redirectUri;
    this.queue = Promise.resolve();
  }

  get clientId() { const own = read("clientId"); return isClientId(own) ? own : this.preset; }
  get session() { const s = read("session"); return s?.refresh && s.clientId === this.clientId ? s : null; }
  get loggedIn() { return this.clientId !== "" && this.session !== null; }
  /** Anmeldungen aus der Zeit vor den eigenen Covern haben diese Erlaubnis noch nicht. */
  get canSetCover() { return (this.session?.scope ?? "").split(" ").includes(COVER_SCOPE); }

  setClientId(id) {
    if (id === this.clientId) return;
    write("clientId", id);
    this.logout(); // Anmeldungen gelten nur für die Client-ID, mit der sie erstellt wurden.
  }

  logout() { remove("session"); }

  // ---------- Anmeldung (Authorization Code mit PKCE, ohne Client-Secret) ----------

  async beginLogin(navigate = (url) => location.assign(url)) {
    const login = { verifier: randomToken(64), state: randomToken(16), clientId: this.clientId };
    write("login", login);
    navigate("https://accounts.spotify.com/authorize?" + new URLSearchParams({
      client_id: this.clientId, response_type: "code", redirect_uri: this.redirectUri, scope: SCOPES,
      state: login.state, code_challenge_method: "S256", code_challenge: await challenge(login.verifier), show_dialog: "true",
    }));
  }

  /** Verarbeitet die Rückkehr von Spotify. Liefert false, wenn die Adresse keine solche Rückkehr ist. */
  async finishLogin(params) {
    if (!params.has("state") || !(params.has("code") || params.has("error"))) return false;
    const login = read("login");
    if (!login || login.state !== params.get("state")) {
      if (this.loggedIn) return false; // zum Beispiel neu geladene Seite
      throw new AppError("Die Anmeldung wurde in einem anderen Fenster begonnen. Tippe hier noch einmal auf „Mit Spotify verbinden“.");
    }
    remove("login");
    if (!params.get("code")) {
      throw new AppError(params.get("error") === "access_denied"
        ? "Du hast den Zugriff in Spotify abgelehnt. Ohne ihn kann die App keine Playlist anlegen."
        : "Spotify meldet bei der Anmeldung: " + params.get("error"));
    }
    const r = await this.#token({ grant_type: "authorization_code", code: params.get("code"), redirect_uri: this.redirectUri, client_id: login.clientId, code_verifier: login.verifier });
    if (!r.ok) throw new AppError(`Spotify hat die Anmeldung abgelehnt (${r.json?.error ?? "Status " + r.status}). Prüfe die Client-ID und versuche es noch einmal.`);
    this.#store(r.json, { refresh: "", scope: SCOPES, clientId: login.clientId });
    return true;
  }

  #token(form, signal) {
    return request(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString(), signal });
  }

  /** `old` ergänzt, was Spotify nur bei Änderungen mitschickt. */
  #store(json, old) {
    if (!json?.access_token) throw new AppError("Spotify hat eine unerwartete Antwort geschickt. Versuche es noch einmal.");
    write("session", { access: json.access_token, refresh: json.refresh_token || old.refresh, expires: Date.now() + json.expires_in * 1000, clientId: old.clientId, scope: json.scope ?? old.scope ?? "" });
  }

  /** Nur eine Erneuerung gleichzeitig, auch über mehrere Tabs, denn Spotify kann den Refresh-Token austauschen. */
  #locked(task) {
    if (navigator.locks) return navigator.locks.request(KEY + "token", task);
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  async #accessToken(rejected, signal) {
    const fresh = (s) => s.access !== rejected && s.expires > Date.now() + 60000;
    const now = this.session;
    if (!now) throw new LoginRequired("Verbinde zuerst dein Spotify-Konto.");
    if (fresh(now)) return now.access;
    return this.#locked(async () => {
      const s = this.session;
      if (!s) throw new LoginRequired("Verbinde zuerst dein Spotify-Konto.");
      if (fresh(s)) return s.access;
      const r = await this.#token({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId }, signal);
      if (r.ok) { this.#store(r.json, s); return this.session.access; }
      if (r.json?.error === "invalid_grant") {
        this.logout();
        throw new LoginRequired("Deine Spotify-Anmeldung ist abgelaufen. Verbinde dein Konto neu.");
      }
      throw new AppError("Spotify konnte die Anmeldung nicht erneuern. Versuche es später noch einmal.");
    });
  }

  // ---------- Web-API ----------

  async #call(method, path, body, signal, type = "application/json") {
    let rejected = null;
    for (let attempt = 0; ; attempt++) {
      const token = await this.#accessToken(rejected, signal);
      const r = await request(API + path, {
        method, signal, body: body && (type === "application/json" ? JSON.stringify(body) : body),
        headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": type }) },
      });
      if (r.ok) return r.json;

      if (r.status === 401 && rejected === null) { rejected = token; continue; }
      if (r.status === 429) {
        if (r.text.includes("QUOTA_EXCEEDED")) throw new AppError("Das Spotify-Kontingent dieser App ist aufgebraucht. Versuche es später noch einmal.");
        if (attempt < 4 && r.retryAfter <= 30) { await sleep((r.retryAfter || attempt + 1) * 1000, signal); continue; }
        throw new AppError("Spotify bremst gerade zu viele Anfragen. Warte ein paar Minuten und versuche es noch einmal.");
      }
      // Anlegen bei Serverfehlern nicht wiederholen, sonst entstehen doppelte Playlists.
      if (r.status >= 500 && attempt < 2 && method !== "POST") { await sleep(800, signal); continue; }

      if (r.status === 401) { this.logout(); throw new LoginRequired("Deine Spotify-Anmeldung ist nicht mehr gültig. Verbinde dein Konto neu."); }
      if (r.status === 403) throw new AppError("Spotify verweigert den Zugriff. Gehört die Client-ID dir, prüfe, ob du mit demselben Konto angemeldet bist und Premium hast. Gehört sie jemand anderem, muss diese Person dich im Spotify-Dashboard unter „User Management“ freischalten.");
      if (r.status === 404) throw new AppError("Diesen Song gibt es bei Spotify nicht (mehr). Prüfe den Link.");
      const msg = r.json?.error?.message;
      throw new AppError(`Spotify meldet einen Fehler (${r.status}${msg ? ": " + msg : ""}).`);
    }
  }

  async userName() { const me = await this.#call("GET", "/me"); return me?.display_name || me?.id || ""; }

  async track(id, signal) { return toSong(await this.#call("GET", "/tracks/" + id, null, signal)); }

  async search(q, limit, offset, signal) {
    const r = await this.#call("GET", "/search?" + new URLSearchParams({ q, type: "track", limit, offset }), null, signal);
    return (r?.tracks?.items ?? []).filter((t) => t && t.is_playable !== false).map(toSong).filter((s) => s.uri);
  }

  async createPlaylist(name, description, songs, signal) {
    const p = await this.#call("POST", "/me/playlists", { name, description, public: false }, signal);
    try {
      // Ab hier nicht mehr abbrechen, sonst bliebe eine leere Playlist zurück.
      await this.#call("POST", `/playlists/${p.id}/items`, { uris: songs.map((s) => s.uri) });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      throw new AppError(`Die Playlist „${name}“ wurde angelegt, aber die Songs konnten nicht hinzugefügt werden. ${e.message}`);
    }
    return { id: p.id, name, url: "https://open.spotify.com/playlist/" + encodeURIComponent(p.id) };
  }

  /** `jpeg` in Base64. Das Cover ist nur eine Zugabe: Klappt es nicht, bleibt die Playlist, wie sie ist. */
  async trySetCover(playlistId, jpeg) {
    try { await this.#call("PUT", `/playlists/${playlistId}/images`, jpeg, undefined, "image/jpeg"); return true; }
    catch (e) { if (e instanceof AppError) return false; throw e; }
  }
}
