// Brücke zum abgeschotteten Rahmen deezer.html (Begründung dort).
let frameReady = null;
let nextId = 0;
const open = new Map();

function frame() {
  frameReady ??= new Promise((resolve) => {
    const f = document.createElement("iframe");
    f.setAttribute("sandbox", "allow-scripts");
    f.hidden = true;
    f.title = "Deezer-Abfrage";
    f.src = new URL("deezer.html", import.meta.url).href;
    f.addEventListener("load", () => resolve(f.contentWindow), { once: true });
    addEventListener("message", (e) => {
      if (e.source !== f.contentWindow || !e.data) return;
      const done = open.get(e.data.id);
      open.delete(e.data.id);
      done?.(e.data.data ?? null);
    });
    document.body.append(f);
  });
  return frameReady;
}

/** Fragt die Deezer-API ab, zum Beispiel "/artist/1/related". Liefert null, wenn keine Antwort kommt. */
export async function deezerGet(path) {
  const target = await frame();
  return new Promise((resolve) => {
    const id = ++nextId;
    open.set(id, resolve);
    setTimeout(() => { if (open.delete(id)) resolve(null); }, 20000);
    target.postMessage({ id, path }, "*"); // Rahmen hat keinen eigenen Ursprung, den man angeben könnte
  });
}
