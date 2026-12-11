// Vercel build step: the site is static (server/cloud-mcp/public) plus the
// functions in api/, so there is nothing to compile. Fail the deploy early if a
// page the routes rely on is missing, instead of shipping a broken site.
import fs from 'node:fs';
const need = ['index.html', 'about.html', 'guide.html', 'storage.html', 'privacy.html', 'terms.html', 'favicon.ico', 'favicon-180.png', 'install.sh'];
const missing = need.filter((f) => !fs.existsSync(new URL(`../server/cloud-mcp/public/${f}`, import.meta.url)));
if (missing.length) { console.error('missing site files:', missing.join(', ')); process.exit(1); }
console.log(`site ok: ${need.length} files in server/cloud-mcp/public`);
