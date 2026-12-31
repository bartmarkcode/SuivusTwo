import { CLIENT_ID } from "./config.js";
import { makeCover } from "./cover.js";
import { DEFAULT_NAME, fillName } from "./name.js";
import { AppError, isAbort } from "./net.js";
import { Recommender } from "./recommender.js";
import { LoginRequired, Spotify, isClientId, isSongLink, resolveTrackId } from "./spotify.js";

const PENDING = "suivustwo.pendingLink";
const SIZE = "suivustwo.size";
const GEMS = "suivustwo.gems";
const NAME = "suivustwo.name";
const $ = (id) => document.getElementById(id);

// Zugleich die Redirect URI: der Ordner, in dem die App liegt
const home = new URL("./", location.href);
home.search = home.hash = "";

const spotify = new Spotify(CLIENT_ID, home.href);
const recommender = new Recommender(spotify);
let running = null;
let installPrompt = null;

// ---------- Ansichten ----------

const show = (id, visible) => { $(id).hidden = !visible; };
const error = (message) => { $("error").textContent = message ?? ""; };

function refresh() {
  const busy = running !== null, loggedIn = spotify.loggedIn;
  show("login", !loggedIn);
  show("form", loggedIn);
  show("create", !busy);
  show("cancel", busy);
  show("paste", !busy && Boolean(navigator.clipboard?.readText));
  show("busy", busy);
  show("switch", loggedIn);
  show("install", !standalone());
  $("switch").disabled = $("openSettings").disabled = $("openSetup").disabled = busy;
  $("link").readOnly = $("sizes").disabled = $("gems").disabled = busy;
  show("coverHint", !busy && !spotify.canSetCover);
  if (!loggedIn) $("account").textContent = "Kein Spotify-Konto verbunden";
  $("empty").textContent = busy ? "Deine Playlist entsteht …\nLass die App so lange geöffnet."
    : loggedIn ? "So kommst du an den Link: Tippe in Spotify beim Song auf „…“, dann „Teilen“ und „Link kopieren“."
    : "Die fertige Playlist erscheint hier und direkt in Spotify.";
}

function showMain() { show("setup", false); show("settings", false); show("main", true); refresh(); }

const standalone = () => matchMedia("(display-mode: standalone)").matches || Boolean(navigator.standalone);
const isIos = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** `invited`: Client-ID aus einem Einrichtungslink. Sie wird nur eingetragen, gespeichert wird erst auf Knopfdruck. */
function showSetup(invited = "") {
  $("clientId").value = invited || spotify.clientId;
  show("invited", invited !== "");
  show("ownSteps", invited === "");
  $("ownLabel").textContent = invited ? "Client-ID" : "Du findest sie in den Einstellungen deiner neuen App. Das „Client secret“ wird nicht gebraucht.";
  // Am iPhone merken sich Safari und das Symbol auf dem Home-Bildschirm ihre Daten getrennt.
  show("iosHint", isIos && !standalone());
  $("iosHint").textContent = invited
    ? "Für das Symbol auf dem iPhone: Kopiere zuerst die Client-ID unten. Tippe dann in Safari auf „Teilen“ und „Zum Home-Bildschirm“, öffne die App dort und füge die Client-ID ein."
    : "Am iPhone zuerst: Tippe in Safari auf „Teilen“, dann „Zum Home-Bildschirm“, und richte die App dort ein. Safari und das Symbol merken sich die Client-ID getrennt.";
  show("shareSetup", invited === "" && spotify.clientId !== "");
  $("setupError").textContent = "";
  $("redirect").value = home.href;
  show("closeSetup", spotify.clientId !== "");
  show("main", false);
  show("setup", true);
  scrollTo(0, 0);
}

function clearResult() { show("result", false); show("empty", true); }

function describe(e) {
  if (e instanceof AppError) return e.message;
  console.error(e);
  return "Unerwarteter Fehler: " + e.message;
}

async function loadAccount() {
  $("account").textContent = "Spotify-Konto verbunden";
  try { $("account").textContent = "Verbunden als " + await spotify.userName(); }
  catch (e) { if (e instanceof LoginRequired) refresh(); error(describe(e)); }
}

const duration = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

function totalLength(ms) {
  const min = Math.floor(ms / 60000);
  return min < 60 ? `${min} Min.` : `${Math.floor(min / 60)} Std. ${min % 60} Min.`;
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

const https = (url) => (url.startsWith("https://") ? url : "");

function picture(url) {
  if (!https(url)) return el("span", "nocover");
  const img = el("img", "");
  img.alt = "";
  img.loading = "lazy";
  img.src = url;
  return img;
}

/** `made`: selbst gestaltetes Cover in Base64, "" wenn es keines gibt. `coverFailed`: Es sollte eines geben. */
function showResult(playlist, songs, size, made, coverFailed) {
  const cover = made ? "data:image/jpeg;base64," + made : https(songs[0].largeCover);
  $("cover").hidden = !cover;
  if (cover) $("cover").src = cover;
  $("name").textContent = playlist.name;
  $("info").textContent = `${songs.length} Songs, ${totalLength(songs.reduce((sum, s) => sum + s.durationMs, 0))}, jetzt in deiner Spotify-Bibliothek.`
    + (songs.length < size ? " Mehr passende waren nicht zu finden." : "")
    + (coverFailed ? " Das eigene Cover hat diesmal nicht geklappt." : "");
  $("open").href = playlist.url;
  $("songs").replaceChildren(...songs.map((s, i) => {
    const li = document.createElement("li");
    const text = el("div", "text");
    text.append(el("div", "title", s.title), el("div", "artist", s.artists.join(", ") + (i === 0 ? " (dein Ausgangssong)" : "")));
    li.append(el("span", "number", i + 1), picture(s.cover), text, el("span", "time", duration(s.durationMs)));
    return li;
  }));
  show("empty", false);
  show("result", true);
}

// ---------- Vorschau des eingefügten Songs ----------

let previewLink = ""; // Link, zu dem die Vorschau gehört
let previewSong = null; // null, solange er noch lädt
let previewTimer = 0;

function showPreview(link, song) {
  previewLink = link;
  previewSong = song;
  const text = el("div", "text");
  if (song) text.append(el("div", "title", song.title), el("div", "artist", song.artists.join(", ")));
  else text.append(el("div", "artist", "Song laden …"));
  const image = picture(song?.largeCover ?? "");
  image.loading = "eager";
  $("preview").replaceChildren(image, text);
  show("preview", link !== "");
}

async function updatePreview() {
  clearTimeout(previewTimer);
  const link = $("link").value.trim();
  if (link === previewLink) return;
  if (!isSongLink(link)) return showPreview("", null);
  showPreview(link, null);
  try {
    // Nicht abbrechen, wenn sich der Link ändert: Dabei könnte eine erneuerte Anmeldung verloren gehen.
    const song = await spotify.track(await resolveTrackId(link));
    if (previewLink === link && !previewSong) showPreview(link, song);
  } catch (e) {
    if (previewLink !== link || previewSong) return;
    showPreview("", null); // Was am Link nicht stimmt, erklärt „Playlist erstellen“.
    if (e instanceof LoginRequired) { refresh(); error(describe(e)); }
  }
}

// ---------- Anzahl der Songs ----------

const sizeInputs = [...document.querySelectorAll("#sizes input")];
const chosenSize = () => Number(sizeInputs.find((i) => i.checked).value);

for (const input of sizeInputs) {
  if (input.value === localStorage.getItem(SIZE)) input.checked = true;
  input.addEventListener("change", () => localStorage.setItem(SIZE, input.value));
}

// ---------- Bekannt oder Geheimtipps ----------

const GEMS_TEXT = ["Vor allem Bekanntes", "Eher Bekanntes", "Ausgewogen", "Eher Geheimtipps", "Vor allem Geheimtipps"];
const chosenGems = () => Number($("gems").value);

function describeGems() {
  const text = GEMS_TEXT[chosenGems() + 2];
  $("gemsText").textContent = text;
  $("gems").setAttribute("aria-valuetext", text);
}

$("gems").value = localStorage.getItem(GEMS) ?? "0";
describeGems();
$("gems").addEventListener("input", () => { describeGems(); localStorage.setItem(GEMS, $("gems").value); });

// ---------- Name der Playlist ----------

const EXAMPLE = { title: "Blinding Lights", artists: ["The Weeknd"] };
const MAX_NAME = 100;
const nameTemplate = () => localStorage.getItem(NAME) || DEFAULT_NAME;

function setTemplate(text) {
  $("nameTemplate").value = text;
  previewName();
}

function previewName() { $("namePreview").textContent = limit(fillName($("nameTemplate").value, EXAMPLE, chosenSize()), MAX_NAME); }

function showSettings() {
  setTemplate(nameTemplate());
  show("main", false);
  show("settings", true);
  scrollTo(0, 0);
}

$("openSettings").addEventListener("click", showSettings);
$("closeSettings").addEventListener("click", showMain);
$("nameTemplate").addEventListener("input", previewName);
for (const b of document.querySelectorAll("#namePresets button")) b.addEventListener("click", () => setTemplate(b.value));
for (const b of document.querySelectorAll("#nameTokens button")) {
  b.addEventListener("click", () => {
    const box = $("nameTemplate");
    if (box.value.length - (box.selectionEnd - box.selectionStart) + b.value.length > box.maxLength) return;
    box.setRangeText(b.value, box.selectionStart, box.selectionEnd, "end");
    previewName();
  });
}
$("settingsForm").addEventListener("submit", (e) => {
  e.preventDefault();
  localStorage.setItem(NAME, $("nameTemplate").value.trim()); // leer: wieder der Standardname
  showMain();
});

// ---------- Playlist erstellen ----------

const limit = (s, max) => ([...s].length <= max ? s : [...s].slice(0, max - 1).join("") + "…");

async function create() {
  if (running) return;
  const link = $("link").value.trim();
  if (!link) return error("Füge zuerst einen Spotify-Songlink ein.");
  const size = chosenSize(), gems = chosenGems();
  const cancel = running = new AbortController();
  const progress = (text) => { $("progress").textContent = text; };
  progress("Song laden …");
  error(null);
  clearResult();
  refresh();
  document.activeElement?.blur(); // Bildschirmtastatur schließen
  // Geht der Bildschirm aus, hält das Handy die Suche an.
  const wake = await navigator.wakeLock?.request("screen").catch(() => null);
  let done = false;
  try {
    const { signal } = cancel;
    const origin = link === previewLink && previewSong ? previewSong : await spotify.track(await resolveTrackId(link, signal), signal);
    showPreview(link, origin);
    progress(`Ähnliche Songs zu „${origin.title}“ suchen …`);
    const songs = await recommender.build(origin, size, gems, progress, signal);
    if (songs.length < 2) throw new AppError("Zu diesem Song wurden keine ähnlichen Songs gefunden. Es wurde keine Playlist angelegt. Versuche es mit einem bekannteren Song.");
    const wantCover = spotify.canSetCover;
    let cover = "";
    if (wantCover) {
      progress("Cover gestalten …");
      cover = await makeCover(songs);
      signal.throwIfAborted();
    }
    progress("Playlist in Spotify anlegen …");
    const playlist = await spotify.createPlaylist(limit(fillName(nameTemplate(), origin, songs.length), MAX_NAME),
      limit(`${songs.length} Songs, ausgehend von „${origin.title}“ von ${origin.artists.join(", ")}. Erstellt mit SuivusTwo.`, 300), songs, signal);
    if (cover && !await spotify.trySetCover(playlist.id, cover)) cover = "";
    showResult(playlist, songs, size, cover, wantCover && !cover);
    $("link").value = "";
    showPreview("", null);
    done = true;
  } catch (e) {
    if (!isAbort(e)) error(describe(e));
  } finally {
    running = null;
    wake?.release().catch(() => {});
    refresh();
  }
  if (done) {
    $("name").focus({ preventScroll: true });
    $("result").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }
}

// ---------- Ereignisse ----------

$("form").addEventListener("submit", (e) => { e.preventDefault(); create(); });
$("cancel").addEventListener("click", () => running?.abort());
$("link").addEventListener("input", () => { clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview, 250); });
$("paste").addEventListener("click", async () => {
  try { $("link").value = (await navigator.clipboard.readText()).trim(); error(null); updatePreview(); }
  catch { error("Die App darf nicht auf die Zwischenablage zugreifen. Halte das Eingabefeld gedrückt und wähle „Einsetzen“."); }
});
$("loginButton").addEventListener("click", async () => {
  error(null);
  try { await spotify.beginLogin(); } catch (e) { error(describe(e)); }
});
$("allowCover").addEventListener("click", async () => {
  error(null);
  const link = $("link").value.trim();
  if (link) sessionStorage.setItem(PENDING, link); // nach der Rückkehr wieder eintragen
  try { await spotify.beginLogin(); } catch (e) { error(describe(e)); }
});
$("switch").addEventListener("click", () => { spotify.logout(); error(null); clearResult(); refresh(); });
$("openSetup").addEventListener("click", () => showSetup());
$("shareLink").addEventListener("click", async () => {
  const url = home.href + "?client=" + spotify.clientId;
  try {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) { await navigator.share({ title: "SuivusTwo einrichten", url }); return; }
    await navigator.clipboard.writeText(url);
    $("shareLink").textContent = "Link kopiert";
    setTimeout(() => { $("shareLink").textContent = "Einrichtungslink teilen"; }, 1800);
  } catch (e) {
    if (!isAbort(e)) prompt("Kopiere diesen Link:", url); // Teilen abgebrochen: nichts tun
  }
});
$("closeSetup").addEventListener("click", showMain);
$("setupForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = $("clientId").value.trim();
  if (!isClientId(id)) {
    $("setupError").textContent = "Das ist keine Client-ID. Sie besteht aus 32 Zeichen, nur Ziffern und den Buchstaben a bis f.";
    return;
  }
  spotify.setClientId(id);
  error(null);
  clearResult();
  showMain();
});
$("copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(home.href); $("copy").textContent = "Kopiert"; }
  catch { $("redirect").select(); return; }
  setTimeout(() => { $("copy").textContent = "Kopieren"; }, 1800);
});
$("install").addEventListener("click", async () => {
  if (!installPrompt) return $("installHelp").showModal();
  installPrompt.prompt();
  installPrompt = null; // lässt sich nur einmal verwenden
});
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; });
addEventListener("appinstalled", () => show("install", false));

// ---------- Start ----------

async function start() {
  const params = new URLSearchParams(location.search);
  if (location.search) history.replaceState(null, "", home.href); // Anmeldecode nicht in der Adresse stehen lassen

  // Aus Spotify geteilter Song. Nur eintragen, nicht sofort loslegen: Jede fremde Seite könnte so einen Link setzen.
  // sessionStorage überlebt den Umweg über die Spotify-Anmeldung.
  const shared = [params.get("url"), params.get("text"), params.get("title")].find((t) => /spotify/i.test(t ?? ""));
  if (shared) sessionStorage.setItem(PENDING, /\S*spotify\S*/i.exec(shared)[0]);

  let problem = null;
  try { await spotify.finishLogin(params); } catch (e) { problem = describe(e); }

  clearResult();
  const invited = isClientId(params.get("client")) && params.get("client") !== spotify.clientId ? params.get("client") : "";
  if (spotify.clientId && !invited) showMain(); else showSetup(invited);
  error(problem);
  if (spotify.loggedIn) {
    $("link").value = sessionStorage.getItem(PENDING) ?? "";
    sessionStorage.removeItem(PENDING);
    if (!problem) { loadAccount(); updatePreview(); }
  }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {}); // nur für den Offline-Start nötig
}

start();
