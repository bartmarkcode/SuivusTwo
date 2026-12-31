// Entspricht src/Recommender.cs der Windows-App. Änderungen an der Bewertung bitte in beiden Dateien machen.
import { AppError, limiter, request, sleep } from "./net.js";
import { deezerGet } from "./deezer.js";

// ---------- Namen vergleichen ----------

const VERSION = /\b(live|remix|rmx|karaoke|instrumental|sped[ -]?up|slowed|nightcore|acoustic|akustik|demo|cover|tribute|a cappella|acapella|8d|commentary)\b/i;
const SPLIT = /\s+(?:feat\.?|ft\.?|featuring|with|x|vs\.?|und|and|&|\+)\s+|\s*[,/;]\s*/i;

/** Titel ohne Zusätze wie „(feat. X)“ oder „- 2011 Remaster“. */
export function clean(title) {
  const t = title.replace(/\s*[([][^)\]]*[)\]]/g, "").replace(/\s+[-–—]\s+.*$/, "").replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, "").trim();
  return t || title.trim();
}

export function key(s) {
  return s.toLowerCase().replace(/ß/g, "ss").normalize("NFD").replace(/[^\p{L}\p{Nd}]/gu, "") || s.trim().toLowerCase();
}

export const titleKey = (t) => key(clean(t));

const split = (s) => s.split(SPLIT).filter((p) => p.trim()).map(key);
const parts = (s) => [...split(s), key(s)];

export function sameArtist(a, b) {
  const x = key(a), y = key(b);
  if (x === y) return true;
  const p = split(a), q = split(b);
  return p.includes(y) || q.includes(x) || p.join("") === q.join(""); // letzteres: „+ The Machine“ und „and the Machine“
}

/** Live-, Remix-, Karaoke-Fassung usw. Nur Zusätze zählen, nicht der eigentliche Titel („Live Forever“). */
export function isAltVersion(title) {
  const c = clean(title);
  return title.length > c.length && VERSION.test(title.split(c).join(" "));
}

/** Halbes und doppeltes Tempo zählen als gleich, weil sie oft nur anders gezählt sind. */
export function tempoBonus(a, b) {
  if (!(a > 0 && b > 0)) return 0;
  const diff = Math.min(...[b, b * 2, b / 2].map((x) => Math.abs(x - a) / a));
  return diff <= 0.04 ? 0.12 : diff <= 0.1 ? 0.05 : -0.05;
}

/** Liefert zu einem Wert seinen Platz unter allen: 0 = kleinster, 1 = größter. */
export function placeIn(values) {
  return (v) => values.reduce((sum, x) => sum + (x < v ? 1 : x === v ? 0.5 : 0), 0) / values.length;
}

export function bestMatch(c, hits) {
  const k = titleKey(c.title), alt = isAltVersion(c.title);
  return hits.find((s) => titleKey(s.title) === k && isAltVersion(s.title) === alt && s.artists.some((a) => sameArtist(a, c.artist))) ?? null;
}

// ---------- Quellen ----------

const LB_ALGORITHM = "session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30";
const TEMPO_CANDIDATES = 36;

// Große Playlists brauchen mehr Kandidaten, mehr Suchen und mehr Songs je Künstler. Bis 20 Songs gelten die Grundwerte.
const topSongs = (total) => Math.max(4, Math.ceil(total / 10));
const maxSearches = (total) => Math.max(60, total * 2);
const perArtist = (total) => Math.max(2, Math.ceil(total / 20));

// Regler „Bekannt – Geheimtipps“ (gems von -2 bis 2): so stark zählt die Bekanntheit je Stufe, 0 lässt alles, wie es ist.
// Richtung Geheimtipps stärker, weil gemeinsame Hördaten von sich aus Hits bevorzugen.
const FAME_WEIGHT = 0.4, GEMS_WEIGHT = 0.6;
const FAME_LOOKUPS = 60;
const SMALL_ARTISTS = 10; // zusätzliche kleinere Künstler je Stufe Richtung Geheimtipps

const isIsrc = (s) => /^[A-Za-z0-9]{12}$/.test(s);
const list = (x) => (Array.isArray(x) ? x.filter(Boolean) : []);

/** Fällt eine Quelle aus, arbeitet die App mit den anderen weiter. Abbrechen bleibt Abbrechen. */
const quiet = (promise, fallback) => promise.catch((e) => { if (e instanceof AppError) return fallback; throw e; });

export class Recommender {
  constructor(spotify, deezer = deezerGet) {
    this.spotify = spotify;
    this.deezerRaw = deezer;
    this.slot = limiter(5);
  }

  /** Liefert den Ausgangssong plus ähnliche Songs, zusammen höchstens `total`. */
  async build(origin, total, gems, progress, signal) {
    progress("Ähnliche Songs suchen …");
    const ranked = await this.rank(origin, total, gems, progress, signal);
    progress("Songs bei Spotify nachschlagen …");
    return this.pick(origin, ranked, total, progress, signal);
  }

  async rank(origin, total, gems, progress, signal) {
    const pool = new Map();
    const add = (c) => {
      if (!c.title?.trim() || !c.artist?.trim()) return;
      const k = titleKey(c.title) + "|" + key(c.artist);
      const old = pool.get(k);
      if (!old) { pool.set(k, c); return; }
      if (isAltVersion(old.title) && !isAltVersion(c.title)) old.title = c.title;
      old.score = Math.max(old.score, c.score) + 0.05; // von mehreren Quellen bestätigt
      old.deezerId ||= c.deezerId;
      old.isrc ||= c.isrc;
      old.plays = Math.max(old.plays, c.plays);
    };
    const none = { bpm: 0, related: [], near: new Set(), fans: new Map(), candidates: [] };
    const [lb, dz] = await Promise.all([quiet(this.#listenBrainz(origin, signal), []), quiet(this.#deezer(origin, topSongs(total), gems, signal), none)]);
    lb.forEach(add);
    dz.candidates.forEach(add);

    const byOrigin = (artist) => origin.artists.some((a) => sameArtist(a, artist));
    for (const c of pool.values()) {
      const rank = dz.related.findIndex((r) => sameArtist(r, c.artist));
      if (rank >= 0) c.score += 0.35 * (1 - rank / 25);
      else if (byOrigin(c.artist)) c.score += 0.15;
      // Welthits werden mit allem zusammen gehört. Gehört der Künstler nicht zum musikalischen Umfeld, zählt das wenig.
      else if (dz.related.length >= 8 && !parts(c.artist).some((p) => dz.near.has(p))) c.score *= 0.45;
    }
    if (gems) {
      progress("Bekanntheit vergleichen …");
      await this.#weighFame([...pool.values()], dz.fans, gems, signal);
    }

    const originAlt = isAltVersion(origin.title), originKey = titleKey(origin.title);
    const ranked = [...pool.values()]
      .filter((c) => originAlt || !isAltVersion(c.title))
      .filter((c) => !(titleKey(c.title) === originKey && byOrigin(c.artist)))
      .sort((a, b) => b.score - a.score);
    if (dz.bpm > 0 && ranked.length) {
      progress("Tempo vergleichen …");
      await Promise.all(ranked.slice(0, TEMPO_CANDIDATES).map((c) => quiet(this.#addTempo(c, dz.bpm, signal), null)));
      ranked.sort((a, b) => b.score - a.score);
    }
    return ranked;
  }

  /** Bekannt ist, was im Vergleich zu den anderen Kandidaten viel gehört wird oder von einem Künstler mit vielen Fans stammt. */
  async #weighFame(candidates, fans, gems, signal) {
    const fansOf = (c) => Math.max(0, ...parts(c.artist).map((p) => fans.get(p) ?? 0));
    // Songs aus den Hördaten kommen ohne Angabe zur Bekanntheit
    const unknown = candidates.filter((c) => !c.plays).sort((a, b) => b.score - a.score).slice(0, FAME_LOOKUPS);
    await Promise.all(unknown.map((c) => quiet(this.#dzFind(c.title, c.artist, signal).then((t) => { c.plays = t?.rank || 0; c.deezerId ||= t?.id ?? 0; }), null)));
    const byPlays = placeIn(candidates.map((c) => c.plays).filter(Boolean));
    const byFans = placeIn(candidates.map(fansOf).filter(Boolean));
    for (const c of candidates) {
      if (!c.plays && !fansOf(c)) continue;
      const fame = Math.max(c.plays ? byPlays(c.plays) : 0, fansOf(c) ? byFans(fansOf(c)) : 0);
      c.score -= gems * (gems > 0 ? GEMS_WEIGHT : FAME_WEIGHT) * (2 * fame - 1);
    }
  }

  // ---------- ListenBrainz / MusicBrainz ----------

  async #get(url, signal) {
    // MusicBrainz ist oft kurz überlastet (503) und bittet dann um eine Sekunde Pause.
    const mb = url.startsWith("https://musicbrainz.org/");
    for (let attempt = 0; ; attempt++) {
      const r = await request(url, { signal });
      if (r.ok) return r.json;
      if ((r.status !== 429 && r.status !== 503) || attempt >= (mb ? 7 : 3)) return null;
      await sleep(mb ? 1200 : 1200 * (attempt + 1), signal);
    }
  }

  async #listenBrainz(origin, signal) {
    let ids = [];
    if (isIsrc(origin.isrc)) {
      const r = await this.#get(`https://musicbrainz.org/ws/2/isrc/${origin.isrc}?fmt=json`, signal);
      ids = list(r?.recordings).map((x) => x.id);
    }
    const found = await this.#similar(ids.slice(0, 4), signal);
    if (found.length >= 15) return found;

    // Dieselbe Aufnahme ist oft mehrfach erfasst, nur manche Einträge haben Hördaten.
    await sleep(1100, signal); // MusicBrainz erlaubt eine Anfrage pro Sekunde
    const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const q = `recording:"${esc(clean(origin.title))}" AND artist:"${esc(origin.artists[0] ?? "")}"`;
    const s = await this.#get("https://musicbrainz.org/ws/2/recording?fmt=json&limit=25&query=" + encodeURIComponent(q), signal);
    const more = list(s?.recordings)
      .filter((x) => !x.video && titleKey(x.title) === titleKey(origin.title) && !/\blive\b/i.test(x.disambiguation ?? ""))
      .map((x) => x.id).filter((id) => !ids.includes(id)).slice(0, 8);
    return [...found, ...await this.#similar(more, signal)];
  }

  async #similar(ids, signal) {
    const rows = [];
    for (const id of ids)
      rows.push(...list(await this.#get(`https://labs.api.listenbrainz.org/similar-recordings/json?recording_mbids=${encodeURIComponent(id)}&algorithm=${LB_ALGORITHM}`, signal)));
    const max = Math.max(0, ...rows.map((r) => r.score || 0));
    if (!max) return [];
    return rows.map((r) => ({ title: r.recording_name ?? "", artist: r.artist_credit_name ?? "", isrc: "", deezerId: 0, plays: 0, score: Math.sqrt((r.score || 0) / max) }));
  }

  // ---------- Deezer ----------

  #dz(path, signal) {
    return this.slot(async () => {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        const r = await this.deezerRaw(path);
        // Limit: 50 Anfragen in 5 Sekunden, gemeldet als Fehlercode 4
        if (r?.error?.code === 4 && attempt < 4) { await sleep(2000, signal); continue; }
        return r && !r.error ? r : null;
      }
    });
  }

  async #dzFind(title, artist, signal) {
    const r = await this.#dz("/search?limit=5&q=" + encodeURIComponent(artist + " " + clean(title)), signal);
    return list(r?.data).find((t) => titleKey(t.title) === titleKey(title) && sameArtist(t.artist?.name ?? "", artist)) ?? null;
  }

  async #deezer(origin, top, gems, signal) {
    const info = { bpm: 0, related: [], near: new Set(), fans: new Map(), candidates: [] }; // near: Radio und Verwandte der Verwandten
    const artist = origin.artists[0] ?? "";
    let track = isIsrc(origin.isrc) ? await this.#dz("/track/isrc:" + origin.isrc, signal) : null;
    if (!track) {
      const hit = await this.#dzFind(origin.title, artist, signal);
      if (hit) track = await this.#dz("/track/" + hit.id, signal);
    }
    let artistId = track?.artist?.id;
    info.bpm = track?.bpm || 0;
    if (!artistId) {
      const a = await this.#dz("/search/artist?limit=5&q=" + encodeURIComponent(artist), signal);
      artistId = list(a?.data).find((x) => key(x.name) === key(artist))?.id;
      if (!artistId) return info;
    }

    const push = (t, score) => info.candidates.push({ title: t.title ?? "", artist: t.artist?.name ?? "", isrc: t.isrc ?? "", deezerId: t.id ?? 0, plays: t.rank || 0, score });
    const [radio, rel] = await Promise.all([this.#dz(`/artist/${artistId}/radio?limit=40`, signal), this.#dz(`/artist/${artistId}/related?limit=20`, signal)]);
    const related = list(rel?.data);
    info.related = related.map((a) => a.name);
    for (const t of list(radio?.data)) { push(t, 0.3); info.near.add(key(t.artist?.name ?? "")); }

    const [second, tops] = await Promise.all([
      Promise.all(related.map((a) => this.#dz(`/artist/${a.id}/related?limit=20`, signal))),
      Promise.all(related.map((a) => this.#dz(`/artist/${a.id}/top?limit=${top}`, signal))),
    ]);
    for (const songs of tops) list(songs?.data).forEach((t, i) => push(t, 0.28 - 0.03 * i));
    const around = second.flatMap((s) => list(s?.data));
    for (const a of around) info.near.add(key(a.name));
    for (const a of [...related, ...around]) info.fans.set(key(a.name), a.nb_fan || 0);

    if (gems > 0) {
      const found = smallArtists(around, new Set([artistId, ...related.map((a) => a.id)])).slice(0, SMALL_ARTISTS * gems);
      const songs = await Promise.all(found.map((x) => this.#dz(`/artist/${x.id}/top?limit=${top}`, signal)));
      found.forEach((x, n) => list(songs[n]?.data).forEach((t, i) => push(t, 0.28 - 0.03 * i + 0.2 * x.closeness)));
    }
    return info;
  }

  async #addTempo(c, originBpm, signal) {
    c.deezerId ||= (await this.#dzFind(c.title, c.artist, signal))?.id ?? 0;
    if (!c.deezerId) return;
    const t = await this.#dz("/track/" + c.deezerId, signal);
    c.isrc ||= t?.isrc ?? "";
    c.score += tempoBonus(originBpm, t?.bpm || 0);
  }

  // ---------- Auswahl bei Spotify ----------

  async pick(origin, ranked, total, progress, signal) {
    const picked = [origin], held = []; // held: passend, aber der Künstler ist schon oft genug vertreten
    const known = (s) => picked.some((p) => p.uri === s.uri ||
      (titleKey(p.title) === titleKey(s.title) && p.artists.some((a) => s.artists.some((b) => key(a) === key(b)))));
    const first = (s) => key(s.artists[0] ?? "");

    // Obergrenze, damit ein schwieriger Song nicht das Spotify-Kontingent leert
    const pool = ranked.slice(0, maxSearches(total));
    for (let i = 0; i < pool.length && picked.length < total; i += 4) {
      const hits = await Promise.all(pool.slice(i, i + 4).map((c) => this.#find(c, signal)));
      for (const s of hits) {
        if (!s || picked.length >= total || known(s)) continue;
        // höchstens zwei Songs je Künstler (bei großen Playlists mehr), der Ausgangssong zählt nicht mit
        const max = perArtist(total) + (first(s) === first(origin) ? 1 : 0);
        (picked.filter((p) => first(p) === first(s)).length < max ? picked : held).push(s);
      }
      progress(`${picked.length} von ${total} Songs gefunden …`);
    }
    for (const s of held) if (picked.length < total && !known(s)) picked.push(s);

    // Letzte Reserve bei sehr unbekannten Songs: weitere Titel desselben Künstlers
    for (let offset = 0; offset < 30 && picked.length < total; offset += 10) {
      const own = await this.spotify.search(`artist:"${quote(origin.artists[0] ?? "")}"`, 10, offset, signal);
      for (const s of own)
        if (picked.length < total && !known(s) && !isAltVersion(s.title) && s.artists.some((a) => sameArtist(a, origin.artists[0] ?? ""))) picked.push(s);
      if (own.length < 10) break;
    }
    return picked;
  }

  async #find(c, signal) {
    const hit = bestMatch(c, await this.spotify.search(`track:"${quote(clean(c.title))}" artist:"${quote(c.artist)}"`, 5, 0, signal));
    return hit ?? bestMatch(c, await this.spotify.search(c.isrc ? "isrc:" + c.isrc : `${c.artist} ${clean(c.title)}`, 5, 0, signal));
  }
}

/** Die weniger bekannte Hälfte der Künstler aus dem weiteren Umfeld, zuerst die mit den meisten Verbindungen zum Ausgangskünstler. */
export function smallArtists(around, known) {
  const seen = new Map();
  for (const a of around) {
    if (known.has(a.id)) continue;
    const old = seen.get(a.id);
    if (old) old.links++; else seen.set(a.id, { id: a.id, fans: a.nb_fan || 0, links: 1 });
  }
  const all = [...seen.values()];
  const median = all.map((a) => a.fans).sort((a, b) => a - b)[Math.floor(all.length / 2)];
  const most = Math.max(1, ...all.map((a) => a.links));
  return all.filter((a) => a.fans <= median).sort((a, b) => b.links - a.links).map((a) => ({ id: a.id, closeness: a.links / most }));
}

const quote = (s) => s.replace(/"/g, " ");
