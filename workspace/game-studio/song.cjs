// Editable tracker interchange. Use the upstream codec, without a demo track.
const fs = require("node:fs");
const { loadUGESong, saveUGESong } = require("./studio/out/cli/uge.js");

function blankSong() {
  const instruments = () => Array.from({ length: 15 }, () => ({
    name: "", length: null, subpatternEnabled: false, subpattern: [],
  }));
  const patterns = Array.from({ length: 4 }, () => Array.from({ length: 64 }, () => ({
    note: null, instrument: null, effectCode: null, effectParam: null,
  })));
  // Round-trip once to expand the editor's default instrument fields.
  return loadUGESong(saveUGESong({
    version: 6, name: "", artist: "", comment: "", filename: "song",
    dutyInstruments: instruments(), waveInstruments: instruments(), noiseInstruments: instruments(),
    waves: [], ticksPerRow: 6, timerEnabled: false, timerDivider: 0, patterns,
    sequence: [{ splitPattern: false, channels: [0, 1, 2, 3] }],
  }));
}

const [operation, input, output] = process.argv.slice(2);
if (operation === "blank" && input && !output || operation === "read" && input && output) {
  const song = operation === "blank" ? blankSong() : loadUGESong(fs.readFileSync(input));
  song.waves = song.waves.map(wave => Array.from(wave));
  fs.writeFileSync(output || input, JSON.stringify(song) + "\n");
} else if (operation === "write" && input && output) {
  const song = JSON.parse(fs.readFileSync(input, "utf8"));
  song.waves = song.waves.map(wave => Uint8Array.from(wave));
  const bytes = saveUGESong(song);
  loadUGESong(bytes);
  fs.writeFileSync(output, bytes);
} else {
  throw new Error("Usage: node song.cjs blank track.json | read track.uge track.json | write track.json track.uge");
}
