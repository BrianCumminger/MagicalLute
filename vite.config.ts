import { defineConfig } from 'vite';

function formatBuildDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}.${month}.${day}`;
}

export default defineConfig({
  // Relative base path so built static files work on any subpath (e.g. GitHub Pages).
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(formatBuildDate()),
  },
});
