import { execFileSync, execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const tauriArgs = process.argv.slice(2);

const env = { ...process.env };
const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';

function prependPathDir(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  const current = env[pathKey] ?? '';
  const parts = current.split(path.delimiter).filter(Boolean);
  const exists = parts.some((p) =>
    process.platform === 'win32' ? p.toLowerCase() === dir.toLowerCase() : p === dir,
  );
  if (!exists) {
    env[pathKey] = `${dir}${path.delimiter}${current}`;
  }
}

const cargoBin = path.join(os.homedir(), '.cargo', 'bin');
prependPathDir(cargoBin);

if (process.platform === 'win32') {
  configureWindowsMsvcEnv();
}

const tauriBin = path.join(
  repoRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tauri.cmd' : 'tauri',
);

const result = fs.existsSync(tauriBin)
  ? spawnSync(tauriBin, tauriArgs, {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
  : spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tauri', ...tauriArgs], {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);

/**
 * Ensures MSVC x64 link.exe and a complete Windows 10/11 SDK are active in `env`
 * so MSVC link.exe takes precedence over POSIX/coreutils link.exe on PATH and
 * multi-version VS BuildTools / partial SDK installs resolve cleanly.
 */
function configureWindowsMsvcEnv() {
  const firstLink = findFirstOnPath('link.exe', env[pathKey] ?? '');
  if (firstLink && /\\VC\\Tools\\MSVC\\/i.test(firstLink)) {
    return;
  }

  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const vswhere = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');

  let vcvarsAll = null;
  let msvcVer = null;

  if (fs.existsSync(vswhere)) {
    try {
      const out = execFileSync(
        vswhere,
        ['-all', '-products', '*', '-property', 'installationPath'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const installPaths = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      for (const installPath of installPaths) {
        const candidate = path.join(installPath, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat');
        const msvcRoot = path.join(installPath, 'VC', 'Tools', 'MSVC');
        if (!fs.existsSync(candidate) || !fs.existsSync(msvcRoot)) continue;

        const validVer = listSubdirsDesc(msvcRoot).find((ver) =>
          fs.existsSync(path.join(msvcRoot, ver, 'bin', 'Hostx64', 'x64', 'link.exe')),
        );
        if (validVer) {
          vcvarsAll = candidate;
          msvcVer = validVer;
          break;
        }
      }
    } catch {
      // Fall through if vswhere fails.
    }
  }

  const sdkRoot = path.join(pf86, 'Windows Kits', '10', 'Lib');
  let winSdkVer = null;
  if (fs.existsSync(sdkRoot)) {
    winSdkVer =
      listSubdirsDesc(sdkRoot).find(
        (ver) =>
          fs.existsSync(path.join(sdkRoot, ver, 'um', 'x64', 'dbghelp.lib')) &&
          fs.existsSync(path.join(sdkRoot, ver, 'ucrt', 'x64', 'ucrt.lib')),
      ) ?? null;
  }

  if (!vcvarsAll || !msvcVer) {
    return;
  }

  const vcArgs = winSdkVer ? `x64 ${winSdkVer} -vcvars_ver=${msvcVer}` : `x64 -vcvars_ver=${msvcVer}`;
  const cmdLine = `call "${vcvarsAll}" ${vcArgs} >nul && set`;
  try {
    const out = execSync(cmdLine, {
      shell: 'cmd.exe',
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split(/\r?\n/)) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const name = line.slice(0, eq);
      const value = line.slice(eq + 1);
      // Keep canonical Path casing to avoid duplicate PATH/Path keys on Windows.
      if (name.toLowerCase() === 'path') {
        env[pathKey] = value;
      } else {
        env[name] = value;
      }
    }
    prependPathDir(cargoBin);
  } catch {
    // Fall through and let cargo report any missing toolchain error.
  }
}

function findFirstOnPath(exeName, pathValue) {
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function listSubdirsDesc(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch {
    return [];
  }
}
