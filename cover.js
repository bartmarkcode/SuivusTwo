// Entspricht src/Cover.cs der Windows-App: gleiches Aussehen, bitte in beiden Dateien ändern.
const SIZE = 640, GAP = 16, CELL = 192, BIG = 2 * CELL + GAP;
const FAR = SIZE - GAP - CELL; // dritte Spalte und dritte Zeile
const CELLS = [[FAR, GAP], [FAR, GAP * 2 + CELL], [GAP, FAR], [GAP * 2 + CELL, FAR]];
const MAX_BASE64 = 250000; // Spotify nimmt höchstens 256 KB

function load(url) {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(resolve, 10000, null);
    const finish = (result) => { clearTimeout(timer); resolve(result); };
    img.crossOrigin = "anonymous"; // sonst ließe sich das fertige Bild nicht auslesen
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = url;
  });
}

/** Kräftigste Farbe eines Bildes (RGBA-Werte) als Farbton 0–360 und Sättigung 0–1. Graue Bilder liefern Sättigung 0. */
export function mainColor(rgba) {
  const buckets = Array.from({ length: 12 }, () => [0, 0, 0, 0]);
  let total = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const c = [rgba[i] / 255, rgba[i + 1] / 255, rgba[i + 2] / 255];
    const chroma = Math.max(...c) - Math.min(...c);
    if (chroma === 0) continue;
    total += chroma;
    const b = buckets[Math.floor(hue(c) / 30) % 12];
    b[0] += chroma;
    c.forEach((v, n) => { b[n + 1] += v * chroma; });
  }
  if (total / (rgba.length / 4) < 0.04) return { h: 0, s: 0 };
  const [weight, ...sums] = buckets.reduce((a, b) => (b[0] > a[0] ? b : a));
  const c = sums.map((x) => x / weight), max = Math.max(...c), min = Math.min(...c);
  return { h: hue(c), s: Math.min(0.65, (max - min) / (1 - Math.abs(max + min - 1))) };
}

function hue([r, g, b]) {
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  return 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
}

/** Gestaltet aus den Albumbildern ein Playlist-Cover. Liefert ein JPEG in Base64 oder "", wenn das Bild des Ausgangssongs fehlt. */
export async function makeCover(songs) {
  const first = songs[0].fullCover;
  if (!first) return "";
  const others = [...new Set(songs.slice(1).map((s) => s.largeCover))].filter((u) => u && u !== songs[0].largeCover).slice(0, CELLS.length);
  const [main, ...small] = await Promise.all([first, ...others].map(load));
  if (!main) return "";

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high";
  g.drawImage(main, 0, 0, 32, 32);
  const { h, s } = mainColor(g.getImageData(0, 0, 32, 32).data);
  const color = (light) => `hsl(${h} ${s * 100}% ${light}%)`;

  g.fillStyle = color(34);
  g.fillRect(0, 0, SIZE, SIZE);
  g.drawImage(main, GAP, GAP, BIG, BIG);
  const loaded = small.filter(Boolean);
  CELLS.forEach(([x, y], i) => {
    if (loaded[i]) return g.drawImage(loaded[i], x, y, CELL, CELL);
    g.fillStyle = color(44 + 4 * i); // zu wenige Bilder: Farbfläche
    g.fillRect(x, y, CELL, CELL);
  });

  // Unten rechts das Zeichen der App: zwei Noten, die zweite folgt der ersten
  g.fillStyle = color(14);
  g.fillRect(FAR, FAR, CELL, CELL);
  const k = 0.62;
  for (const [x, y, light] of [[48, 134, 62], [136, 106, 84]]) {
    const left = FAR + CELL / 2 + (x - 128) * k, top = FAR + CELL / 2 + (y - 113) * k;
    g.fillStyle = color(light);
    g.beginPath();
    g.ellipse(left + 36 * k, top + 29 * k, 36 * k, 29 * k, 0, 0, 2 * Math.PI);
    g.fill();
    g.fillRect(left + 58 * k, top - 72 * k, 14 * k, 102 * k);
  }

  for (let quality = 0.9; quality > 0.3; quality -= 0.1) {
    const base64 = canvas.toDataURL("image/jpeg", quality).split(",")[1];
    if (base64.length <= MAX_BASE64) return base64;
  }
  return "";
}
