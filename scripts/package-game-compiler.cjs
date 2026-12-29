// Compile the pinned official GB Studio CLI from its upstream checkout.
// See workspace/game-studio/README.md for the exact revision and install command.
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const { mkdtempSync } = fs;
const { tmpdir } = require("node:os");

async function main() {
  const source = path.resolve(process.argv[2]);
  const artifact = path.resolve(process.argv[3]);
  const { studio } = require("../workspace/game-studio/upstream.json");
  const revision = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (revision !== studio.commit) throw new Error("Expected GB Studio commit " + studio.commit);
  process.chdir(source);
  const load = createRequire(path.join(source, "package.json"));
  if (load("./package.json").version !== "4.3.2") throw new Error("Expected GB Studio 4.3.2");
  const webpack = load("webpack");
  process.env.NO_TYPE_CHECKING = "1";
  const config = load("./src/apps/gb-studio-cli/webpack.cli.config.js");
  const stage = mkdtempSync(path.join(tmpdir(), "sammy-gbstudio-"));
  try {
    // The official CLI supports plain Node (getAppLocale falls back to English).
    // Drop the optional desktop Electron import when packaging for a headless guest.
    config.target = "node";
    config.entry.uge = {
      import: path.join(source, "src/shared/lib/uge/ugeHelper.ts"),
      library: { type: "commonjs2" },
    };
    config.resolve.alias.electron = false;
    config.output.path = stage;
    config.mode = "production";
    config.devtool = false;
    const stats = await new Promise((resolve, reject) =>
      webpack(config, (error, result) => {
        if (error || result.hasErrors()) reject(error || new Error(result.toString({ warnings: false })));
        else resolve(result);
      }),
    );
    const packages = new Set();
    function locate(modules) {
      for (const mod of modules) {
        const name = mod.nameForCondition || "";
        const match = name.match(/^(.*[/\\]node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+)/);
        if (match) packages.add(match[1]);
        locate(mod.modules || []);
      }
    }
    locate(stats.toJson({ all: false, modules: true, nestedModules: true }).modules);
    const notices = [fs.readFileSync(path.join(source, "LICENSE"), "utf8")];
    for (const dir of [...packages].sort()) {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json")));
      const files = fs
        .readdirSync(dir)
        .filter(
          (file) =>
            /^(licen[sc]e|copying|notice)([.-]|$)/i.test(file) && fs.statSync(path.join(dir, file)).isFile(),
        );
      if (!files.length && pkg.name === "rgbquant") files.push("README.md");
      if (!files.length) throw new Error("Missing notice for " + pkg.name);
      notices.push(
        [
          pkg.name + " " + pkg.version + " (" + JSON.stringify(pkg.license) + ")",
          ...files.sort().map((file) => fs.readFileSync(path.join(dir, file), "utf8")),
        ].join("\n"),
      );
    }
    fs.writeFileSync(path.join(stage, "THIRD_PARTY_NOTICES.txt"), notices.join("\n\n"));
    // A deterministic archive makes the tracked distribution reproducible.
    execFileSync("python3", [
      "-c",
      [
        "import gzip, io, pathlib, sys, tarfile",
        "src=pathlib.Path(sys.argv[1])",
        "with open(sys.argv[2],'wb') as dest, gzip.GzipFile(filename='',fileobj=dest,mode='wb',mtime=0) as gz, tarfile.open(fileobj=gz,mode='w') as tar:",
        " for file in sorted(src.iterdir()):",
        "  data=file.read_bytes(); entry=tarfile.TarInfo(file.name); entry.size=len(data); entry.mode=0o644; tar.addfile(entry,io.BytesIO(data))",
      ].join("\n"),
      stage,
      artifact,
    ]);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
