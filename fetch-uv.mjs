// Downloads the uv binary that ships inside the app (Tauri "externalBin") into
// src-tauri/binaries/uv-<target-triple>[.exe]. Runs before every dev/build; skips
// anything already downloaded. On macOS it also builds the universal (Intel + Apple
// Silicon) binary that `tauri build --target universal-apple-darwin` needs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync, chmodSync, readdirSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UV_VERSION = '0.13.9';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src-tauri', 'binaries');

function hostTriple() {
  const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  return /host: (\S+)/.exec(out)[1];
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) { const r = findFile(p, name); if (r) return r; }
    else if (entry === name) return p;
  }
  return null;
}

async function fetchUv(triple) {
  const exe = triple.includes('windows') ? '.exe' : '';
  const dest = join(outDir, `uv-${triple}${exe}`);
  if (existsSync(dest)) return dest;
  const ext = triple.includes('windows') ? 'zip' : 'tar.gz';
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${triple}.${ext}`;
  console.log(`fetch-uv: downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`);
  const tmp = mkdtempSync(join(tmpdir(), 'uv-'));
  const archive = join(tmp, `uv.${ext}`);
  writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  if (ext === 'zip' && process.platform === 'win32') {
    // GitHub's Windows runners may put Git's GNU tar first on PATH, which can't read .zip
    execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${tmp}' -Force`]);
  } else {
    execFileSync('tar', ['-xf', archive, '-C', tmp]);
  }
  const bin = findFile(tmp, `uv${exe}`);
  if (!bin) throw new Error('uv binary not found in archive');
  mkdirSync(outDir, { recursive: true });
  copyFileSync(bin, dest);
  if (!exe) chmodSync(dest, 0o755);
  rmSync(tmp, { recursive: true, force: true });
  return dest;
}

const host = hostTriple();
if (host.endsWith('apple-darwin')) {
  const arm = await fetchUv('aarch64-apple-darwin');
  const intel = await fetchUv('x86_64-apple-darwin');
  const uni = join(outDir, 'uv-universal-apple-darwin');
  if (!existsSync(uni)) execFileSync('lipo', ['-create', '-output', uni, arm, intel]);
} else {
  await fetchUv(process.env.TAURI_ENV_TARGET_TRIPLE || host);
}
