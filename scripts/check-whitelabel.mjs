import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '../apps/web/dist');

if (!fs.existsSync(distDir)) {
  console.error(`Client build directory not found: ${distDir}. Run "npm run build" first.`);
  process.exit(1);
}

const entryHtmls = ['index.html', 'login.html'];
const visited = new Set();
const queue = entryHtmls.map((f) => path.join(distDir, f));

for (const entry of queue) {
  if (!fs.existsSync(entry)) {
    console.error(`Expected client entry HTML is missing: ${entry}`);
    process.exit(1);
  }
}

const addAsset = (baseFile, ref) => {
  if (!ref || /^https?:|^data:|^mailto:/i.test(ref)) return;
  const cleanRef = ref.split('?')[0].split('#')[0];
  if (!/\.(js|mjs|css|html)$/i.test(cleanRef)) return;
  const resolved = cleanRef.startsWith('/')
    ? path.join(distDir, cleanRef.slice(1))
    : path.resolve(path.dirname(baseFile), cleanRef);
  if (resolved.startsWith(distDir) && fs.existsSync(resolved) && !visited.has(resolved)) {
    queue.push(resolved);
  }
};

while (queue.length > 0) {
  const file = queue.shift();
  if (visited.has(file)) continue;
  visited.add(file);

  const body = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.html')) {
    for (const m of body.matchAll(/(?:src|href)="([^"]+)"/g)) {
      addAsset(file, m[1]);
    }
  } else if (/\.(js|mjs)$/i.test(file)) {
    for (const m of body.matchAll(/(?:from|import\s*\(|import)\s*["'](\.[^"']+\.(?:js|mjs|css))["']/g)) {
      addAsset(file, m[1]);
    }
  }
}

if (visited.size < 4) {
  console.error('Unexpectedly small client bundle graph:', Array.from(visited));
  process.exit(1);
}

const forbidden = /runexis|didapi/i;
const leaks = [];
for (const file of visited) {
  const body = fs.readFileSync(file, 'utf8');
  if (forbidden.test(body)) {
    leaks.push(path.relative(distDir, file));
  }
}

if (leaks.length > 0) {
  console.error('White-label violation in client bundle:', leaks);
  process.exit(1);
}

console.log(`WHITE_LABEL_OK (${visited.size} client graph files checked)`);
