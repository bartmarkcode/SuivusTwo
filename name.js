// Entspricht src/PlaylistName.cs der Windows-App: gleiche Platzhalter, bitte in beiden Dateien ändern.
export const DEFAULT_NAME = "Ähnlich wie [Song]";

/** Setzt die Platzhalter [Song], [Künstler], [Anzahl] und [Datum] ein. Bleibt nichts übrig, gilt der Standardname. */
export function fillName(template, song, count, date = new Date()) {
  const two = (n) => String(n).padStart(2, "0");
  const values = {
    song: song.title,
    "künstler": song.artists.join(", "),
    anzahl: String(count),
    datum: `${two(date.getDate())}.${two(date.getMonth() + 1)}.${date.getFullYear()}`,
  };
  const fill = (text) => text.replace(/\[(song|künstler|anzahl|datum)\]/gi, (_, key) => values[key.toLowerCase()]).replace(/\s+/g, " ").trim();
  return fill(template.normalize("NFC")) || fill(DEFAULT_NAME);
}
