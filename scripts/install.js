// Copyright (c) 2026 Delta Agent Cloud Authors
// SPDX-License-Identifier: MIT

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const os = require("os");
const crypto = require("crypto");

const PKG = "@delta-infra/cli";

  // The version of the package npm is installing. Its bundled checksums.txt is
  // the only checksum source a mirror cannot tamper with, so the downloaded
  // asset and the expected checksum always have to describe the same version.
  const PACKAGED_VERSION = require("../package.json").version.replace(/-.*$/, "");

  // The newest version the registry knows about. Used as a fallback when the
  // packaged version has no matching release.
  function registryLatestVersion() {
    try {
      const npmArgs = ["view", PKG, "version"];
      const command = process.platform === "win32" ? "cmd.exe" : "npm";
      const args = process.platform === "win32" ? ["/d", "/c", "npm.cmd", ...npmArgs] : npmArgs;
      const out = execFileSync(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15000,
        encoding: "utf8",
      });
      const ver = out.trim();
      if (/^\d+\.\d+\.\d+/.test(ver)) return ver;
    } catch {}
    return null;
  }

  // Resolve the version to download:
  //   env var > the packaged version > npm registry (fallback)
  function resolveVersion() {
    if (process.env.DELTA_CLI_VERSION) return process.env.DELTA_CLI_VERSION.replace(/^v/, "");
    // The packaged version is what the user asked npm to install. Resolving to
    // the registry's "latest" instead downloads the newest asset and verifies it
    // against this package's older checksums.txt, which can never match.
    if (PACKAGED_VERSION) return PACKAGED_VERSION;
    return registryLatestVersion() || PACKAGED_VERSION;
  }

  const VERSION = resolveVersion();
let installedVersion = "";
const NAME = "delta-cli";
const REPO = "yzailab/delta-infra-cli";
const DEFAULT_ALLOWED_HOSTS = new Set([
  "github.com",
  "gh-proxy.com",
  "ghproxy.net",
  "gh.ddlc.top",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "raw.githubusercontent.com",
  "registry.npmmirror.com",
]);
const DEFAULT_ALLOWED_HOST_PREFIXES = [
  "github-production-release-asset-",
];

const PLATFORM_MAP = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
};

const ARCH_MAP = {
  x64: "amd64",
  arm64: "arm64",
};

const platform = PLATFORM_MAP[process.platform];
const arch = ARCH_MAP[process.arch];

const isWindows = process.platform === "win32";
const ext = isWindows ? ".zip" : ".tar.gz";
const archiveName = `${NAME}-${platform}-${arch}${ext}`;
const GITHUB_URL = `https://github.com/${REPO}/releases/download/v${VERSION}/${archiveName}`;

const binDir = path.join(__dirname, "..", "bin");
const dest = path.join(binDir, NAME + (isWindows ? ".exe" : ""));

// ── Mirror URL resolution ──────────────────────────────────────────────────

var _curlTimeoutMs = null;

function _getCurlTimeout() {
  if (_curlTimeoutMs !== null) return _curlTimeoutMs;
  var env = process.env.DELTA_CLI_DOWNLOAD_TIMEOUT;
  var t = env ? parseInt(env, 10) : 0;
  _curlTimeoutMs = t > 0 ? t : 60000;
  return _curlTimeoutMs;
}

// GitHub release download mirrors.
// Format: [hostname, urlPrefix] — urlPrefix is prepended to the GitHub URL.
var _MIRROR_LIST = [
  ["gh.ddlc.top", "https://gh.ddlc.top"],
  ["ghproxy.net", "https://ghproxy.net"],
  ["gh-proxy.com", "https://gh-proxy.com"],
];

// A safe "discard" output path for curl. /dev/null does not exist on Windows
// and makes curl fail with "client returned ERROR on write" (exit 23), which
// silently broke mirror probing on Windows. Use a throwaway temp file instead.
function discardOutputPath() {
  if (process.platform !== "win32") return "/dev/null";
  try {
    return path.join(os.tmpdir(), "delta-cli-probe-" + process.pid + ".out");
  } catch {
    return "delta-cli-probe-" + process.pid + ".out";
  }
}

function removeDiscardOutput(p) {
  if (process.platform === "win32" && p) {
    try { fs.unlinkSync(p); } catch {}
  }
}

// Quick connectivity check: fetch a small file (checksums.txt) from each
// mirror and return only the ones that respond within the probe timeout.
function probeMirrors(version, cb) {
  console.error("Probing " + _MIRROR_LIST.length + " download mirrors...");
  var probeUrl = "/https://github.com/" + REPO + "/releases/download/v" + version + "/checksums.txt";
  var results = [];
  var pending = _MIRROR_LIST.length;
  var done = false;

  function finish() {
    if (done) return;
    done = true;
    if (results.length > 0) {
      console.error("Found " + results.length + " available mirror(s)");
    } else {
      console.error("No mirror responded, falling back to GitHub source");
    }
    cb(results);
  }

  if (pending === 0) return finish();

  for (var i = 0; i < _MIRROR_LIST.length; i++) {
    (function(idx) {
      var entry = _MIRROR_LIST[idx];
      var host = entry[0];
      var prefix = entry[1];
      var testUrl = prefix + probeUrl;
      var discardPath = discardOutputPath();
      var args = [
        "--fail", "--location", "--silent", "--show-error",
        "--connect-timeout", "3", "--max-time", "5",
        "--output", discardPath, testUrl,
      ];
      var child;
      try {
        child = require("child_process").spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
        var stdout = "";
        var stderr = "";
        child.stdout.on("data", function(d) { stdout += d; });
        child.stderr.on("data", function(d) { stderr += d; });
        child.on("close", function(code) {
          removeDiscardOutput(discardPath);
          if (code === 0) {
            results.push(prefix + "/https://github.com/" + REPO + "/releases/download/v" + version + "/" + archiveName);
          }
          pending--;
          if (pending === 0) finish();
        });
        child.on("error", function() {
          removeDiscardOutput(discardPath);
          pending--;
          if (pending === 0) finish();
        });
      } catch (e) {
        removeDiscardOutput(discardPath);
        pending--;
        if (pending === 0) finish();
      }
    })(i);
  }
  // Safety timeout: if probes hang, continue without mirrors after 10s
  setTimeout(finish, 5000);
}

function releaseAssetUrls(version, assetName, cb) {
  var urls = [];
  var mirror = process.env.DELTA_CLI_MIRROR || "";
  if (mirror) {
    // The mirror proxies the full GitHub release URL by prefixing it (same
    // scheme the probed mirrors use, e.g. https://<mirror>/https://github.com/...).
    // A bare "https://<mirror>/yzailab/..." 404s on these proxy-style mirrors.
    urls.push("" + mirror.replace(/\/$/, "") + "/https://github.com/" + REPO + "/releases/download/v" + version + "/" + assetName);
  }
  // Probe mirrors in parallel first, then fallback
  probeMirrors(version, function(mirrorUrls) {
    for (var i = 0; i < mirrorUrls.length; i++) {
      urls.push(mirrorUrls[i]);
    }
    // GitHub source (last resort)
    urls.push(GITHUB_URL);
    cb(urls);
  });
}

function assertAllowedHost(url) {
  const { hostname } = new URL(url);
  const allowlist = new Set(DEFAULT_ALLOWED_HOSTS);
  (process.env.DELTA_CLI_MIRROR_ALLOWLIST || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .forEach((h) => allowlist.add(h));
  for (const allowed of allowlist) {
    if (hostname === allowed || hostname.endsWith("." + allowed)) return;
  }
  for (const prefix of DEFAULT_ALLOWED_HOST_PREFIXES) {
    if (hostname.startsWith(prefix)) return;
  }
  throw new Error(`Download host not allowed: ${hostname}`);
}

// ── curl version detection (for --ssl-revoke-best-effort) ──────────────────

function isCurlVersionSupported(versionOutput) {
  const match = String(versionOutput).match(/^\s*curl\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return false;
  const major = parseInt(match[1], 10);
  const minor = parseInt(match[2], 10);
  return major > 7 || (major === 7 && minor >= 70);
}

let _curlSupportsSslRevokeBestEffort;

function curlSupportsSslRevokeBestEffort() {
  if (_curlSupportsSslRevokeBestEffort !== undefined) {
    return _curlSupportsSslRevokeBestEffort;
  }
  try {
    const output = execFileSync("curl", ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 5000,
    });
    _curlSupportsSslRevokeBestEffort = isCurlVersionSupported(output);
  } catch {
    _curlSupportsSslRevokeBestEffort = false;
  }
  return _curlSupportsSslRevokeBestEffort;
}

// ── Download ───────────────────────────────────────────────────────────────

function download(url, destPath) {
  assertAllowedHost(url);
  const args = [
    "--fail", "--location", "--silent", "--show-error",
    "--connect-timeout", "10",
    "--max-time", "45",
    "--speed-limit", "50000", "--speed-time", "10",
    "--max-redirs", "3",
    "--output", destPath,
  ];
  if (isWindows && curlSupportsSslRevokeBestEffort()) {
    args.unshift("--ssl-revoke-best-effort");
  }
  args.push(url);
  execFileSync("curl", args, { stdio: ["ignore", "ignore", "pipe"] });
}

// ── Extraction ─────────────────────────────────────────────────────────────

function extractZipWindows(archivePath, destDir) {
  const psOpts = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"];
  const psEnv = {
    DELTA_CLI_ARCHIVE: archivePath,
    DELTA_CLI_DEST: destDir,
  };
  try {
    const dotnet =
      "$ErrorActionPreference='Stop';" +
      "Add-Type -AssemblyName System.IO.Compression.FileSystem;" +
      "[System.IO.Compression.ZipFile]::ExtractToDirectory($env:DELTA_CLI_ARCHIVE,$env:DELTA_CLI_DEST)";
    execFileSync("powershell.exe", [...psOpts, dotnet], { stdio: ["ignore", "inherit", "inherit"], env: psEnv });
  } catch (primaryErr) {
    try {
      const cmdlet =
        "$ErrorActionPreference='Stop';" +
        "Expand-Archive -LiteralPath $env:DELTA_CLI_ARCHIVE -DestinationPath $env:DELTA_CLI_DEST -Force";
      execFileSync("powershell.exe", [...psOpts, cmdlet], { stdio: ["ignore", "inherit", "inherit"], env: psEnv });
    } catch (secondErr) {
      try {
        execFileSync("tar", ["-xf", archivePath, "-C", destDir], { stdio: "ignore" });
      } catch (fallbackErr) {
        throw new Error(
          `Failed to extract ${archivePath}. ` +
          `.NET ZipFile: ${primaryErr.message}. ` +
          `Expand-Archive: ${secondErr.message}. ` +
          `tar: ${fallbackErr.message}`
        );
      }
    }
  }
}

// ── Checksum ───────────────────────────────────────────────────────────────

function parseChecksums(content, archiveName) {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const hash = match[1];
    const name = match[2];
    if (name === archiveName) return hash;
  }
  throw new Error(`Checksum entry not found for ${archiveName}`);
}

function getExpectedChecksum(archiveName, checksumsDir) {
  const dir = checksumsDir || path.join(__dirname, "..");
  const checksumsPath = path.join(dir, "checksums.txt");
  if (!fs.existsSync(checksumsPath)) {
    console.error("[WARN] checksums.txt not found, skipping checksum verification");
    return null;
  }
  return parseChecksums(fs.readFileSync(checksumsPath, "utf8"), archiveName);
}

// The canonical URL of one file inside a release, optionally through the
// configured mirror.
function releaseFileUrl(version, name) {
  const url = "https://github.com/" + REPO + "/releases/download/v" + version + "/" + name;
  const mirror = process.env.DELTA_CLI_MIRROR || "";
  if (mirror) return mirror.replace(/\/$/, "") + "/" + url;
  return url;
}

// The checksum of the release that is actually being downloaded. The bundled
// checksums.txt only describes the packaged version, so any other version has
// to bring its own checksums.txt from that same release.
function expectedChecksumFor(version, archiveName, tmpDir) {
  if (version === PACKAGED_VERSION) return getExpectedChecksum(archiveName);
  const dest = path.join(tmpDir, "checksums-" + version + ".txt");
  try {
    download(releaseFileUrl(version, "checksums.txt"), dest);
  } catch (e) {
    console.error("[WARN] could not fetch checksums for v" + version + ": " + e.message + " — skipping checksum verification");
    return null;
  }
  try {
    return parseChecksums(fs.readFileSync(dest, "utf8"), archiveName);
  } catch (e) {
    console.error("[WARN] " + e.message + " — skipping checksum verification");
    return null;
  }
}

function verifyChecksum(archivePath, expectedHash) {
  if (expectedHash === null) return;
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(archivePath, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  const actual = hash.digest("hex");
  if (actual.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error(
      `[SECURITY] Checksum mismatch for ${path.basename(archivePath)}: expected ${expectedHash} but got ${actual}`
    );
  }
}

// ── Main install ───────────────────────────────────────────────────────────

function extractAndInstall(tmpDir, archivePath) {
  try {
    if (isWindows) {
      console.error("Extracting archive...");
      extractZipWindows(archivePath, tmpDir);
    } else {
      console.error("Extracting archive...");
      execFileSync("tar", ["-xzf", archivePath, "-C", tmpDir], { stdio: "ignore" });
    }

    const binaryName = NAME + (isWindows ? ".exe" : "");
    const releaseName = NAME + "-" + platform + "-" + arch + (isWindows ? ".exe" : "");
    const extractedBinary = [
      path.join(tmpDir, releaseName),
      path.join(tmpDir, binaryName),
      path.join(tmpDir, "bin", releaseName),
    ].find(file => fs.existsSync(file));
    if (!extractedBinary) {
      throw new Error("Binary not found in extracted archive. Files: " + fs.readdirSync(tmpDir).join(", "));
    }
    fs.copyFileSync(extractedBinary, dest);
    fs.chmodSync(dest, 0o755);
    ensureExecutable(path.join(__dirname, "run.js"));
    console.error("Installed to " + dest);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Run the installed binary's --version as a post-install self-check. A binary
// that is present but cannot execute is exactly what the run.js fallback cannot
// repair, so fail the install loudly instead of leaving a broken CLI that only
// explodes on first use.
function selfCheck() {
  let versionOut;
  try {
    versionOut = execFileSync(dest, ["--version"], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (e) {
    console.error("[FAIL] Self-check failed: the downloaded binary does not run:");
    console.error("  Binary: " + dest);
    console.error("  Reason: " + (e.message || e));
    console.error("  Try one of:");
    console.error("    1. Re-run: npm install -g " + PKG);
    console.error("    2. Check antivirus / SmartScreen restrictions on the binary above");
    console.error("    3. Install from a local archive: DELTA_CLI_ARCHIVE=<path-to-" + archiveName + "> npm install -g " + PKG);
    process.exit(1);
  }
  return versionOut;
}

function install() {
  fs.mkdirSync(binDir, { recursive: true });
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delta-cli-"));
  var archivePath = path.join(tmpDir, archiveName);

  // The packaged version first; the registry's latest is a fallback for a
  // package whose version has no matching release.
  var candidates = [VERSION];
  var latest = registryLatestVersion();
  if (latest && latest !== VERSION) candidates.push(latest);

  var vi = 0;
  function tryNextVersion() {
    if (vi >= candidates.length) {
      console.error("[FAIL] delta-cli could not be installed from any source");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      process.exit(1);
    }
    var version = candidates[vi++];
    releaseAssetUrls(version, archiveName, function(downloadUrls) {
      var lastErr;
      for (var i = 0; i < downloadUrls.length; i++) {
        try {
          console.error("Downloading from " + downloadUrls[i]);
          download(downloadUrls[i], archivePath);
          console.error("Download complete, verifying checksum...");
          const expectedHash = expectedChecksumFor(version, archiveName, tmpDir);
          verifyChecksum(archivePath, expectedHash);
          console.error("Checksum verified");
          extractAndInstall(tmpDir, archivePath);
          installedVersion = selfCheck();
          // Success is reported only here — after the async download + checksum +
          // self-check actually completed (install() itself returns synchronously).
          console.error(`${NAME} v${VERSION} installed successfully (self-check: ${installedVersion})`);
          return;
        } catch (e) {
          console.error("Failed: " + e.message + " (" + downloadUrls[i] + ")");
          lastErr = e;
        }
      }
      console.error("Version v" + version + " could not be installed: " + (lastErr ? lastErr.message : "no source responded"));
      tryNextVersion();
    });
  }

  tryNextVersion();
}

function ensureExecutable(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o755);
  } catch {}
}

// ── Entry ──────────────────────────────────────────────────────────────────

if (require.main === module) {
  if (!platform || !arch) {
    console.error(`Unsupported platform: ${process.platform}-${process.arch}`);
    process.exit(1);
  }

  // npx postinstall guard: skip binary download in ephemeral npx context
  const isNpxPostinstall =
    process.env.npm_command === "exec" && !process.env.DELTA_CLI_RUN;

  if (isNpxPostinstall) {
    process.exit(0);
  }

  try {
    install();
    // The success message is printed by install() after the async download +
    // checksum + self-check complete; stdout must stay free for structured data.
  } catch (err) {
    console.error(`Failed to install ${NAME}:`, err.message);
    console.error(
      `\nIf you are behind a firewall or in a restricted network, try one of:\n` +
      `  # 1. Use a proxy:\n` +
      `  export https_proxy=http://your-proxy:port\n` +
      `  npm install -g ${PKG}\n\n` +
      `  # 2. Point to a corporate npm mirror:\n` +
      `  npm install -g ${PKG} --registry=https://your-corp-mirror/\n` +
      `\nOr manually download from:\n` +
      `  https://github.com/${REPO}/releases/tag/v${VERSION}`
    );
    process.exit(1);
  }
}

module.exports = {
  getExpectedChecksum, verifyChecksum, assertAllowedHost,
  isCurlVersionSupported, curlSupportsSslRevokeBestEffort,
};
