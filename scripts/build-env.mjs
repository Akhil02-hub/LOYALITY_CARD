/* Build step for Vercel (and `npm run build` locally).
 *
 * Copies only the files meant to be public into dist/:
 *   index.html, style.css, app.js, terms.html, admin/, vendor/qrcode.min.js
 *
 * The site is a static frontend + Vercel Functions (api/). Database URLs and
 * admin credentials live only in server-side environment variables, so no
 * config or secret file is generated into dist/.
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

const staticFiles = ['index.html', 'style.css', 'app.js', 'terms.html'];
for (const file of staticFiles) {
  if (!existsSync(join(root, file))) {
    console.error(`[build] Required file missing: ${file}`);
    process.exit(1);
  }
}

const adminFiles = ['index.html', 'admin.css', 'admin.js'];
for (const file of adminFiles) {
  if (!existsSync(join(root, 'admin', file))) {
    console.error(`[build] Required file missing: admin/${file}`);
    process.exit(1);
  }
}

const qrFile = join(root, 'vendor', 'qrcode.min.js');
if (!existsSync(qrFile)) {
  console.error('[build] Required asset missing: vendor/qrcode.min.js (run "npm run vendor")');
  process.exit(1);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

for (const file of staticFiles) {
  cpSync(join(root, file), join(dist, file));
}
mkdirSync(join(dist, 'admin'), { recursive: true });
for (const file of adminFiles) {
  cpSync(join(root, 'admin', file), join(dist, 'admin', file));
}
mkdirSync(join(dist, 'vendor'), { recursive: true });
cpSync(qrFile, join(dist, 'vendor', 'qrcode.min.js'));

const copied = [...staticFiles, ...adminFiles.map((file) => `admin/${file}`), 'vendor/qrcode.min.js'];
console.log(`[build] dist/ ready (${copied.join(', ')}).`);
console.log(`[build] Output: ${relative(root, dist)}`);
