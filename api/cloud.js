// Forge3D Cloud MCP connector + installer downloads (server/cloud-mcp) as a
// Vercel Function. Public paths: /mcp, /health, /download/*, and the relay
// paths, which answer "not available" here (see RELAY_ON in that file).
import { handle } from '../server/cloud-mcp/index.mjs';
import { restorePath } from './_route.js';

export default function cloud(req, res) {
  return handle(restorePath(req), res);
}
