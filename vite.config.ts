import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';

function formatBuildSuffix(count: number): string {
  if (count <= 1) return '';
  let n = count;
  let suffix = '';
  while (n > 0) {
    n -= 1;
    suffix = String.fromCharCode(97 + (n % 26)) + suffix;
    n = Math.floor(n / 26);
  }
  return suffix;
}

function getTodayCommitCount(isoDate: string): number {
  try {
    const out = execFileSync(
      'git',
      [
        'rev-list',
        '--count',
        `--since=${isoDate} 00:00:00`,
        `--until=${isoDate} 23:59:59`,
        'HEAD',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const parsed = Number.parseInt(out, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function formatBuildVersion(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const count = getTodayCommitCount(`${year}-${month}-${day}`);
  return `${year}.${month}.${day}${formatBuildSuffix(count)}`;
}

export default defineConfig({
  // Relative base path so built static files work on any subpath (e.g. GitHub Pages and Tauri).
  base: './',
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(formatBuildVersion()),
  },
});
