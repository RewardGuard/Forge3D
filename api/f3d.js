// F3D Cloud accounts + metered AI (server/cloud-api) as a Vercel Function.
// Public path: https://<domain>/f3d-api/*  (see vercel.json).
// Needs DATABASE_URL (Neon Postgres) and JWT_SECRET; see server/deploy/DEPLOY-VERCEL.md.
import { handle } from '../server/cloud-api/index.mjs';
import { restorePath } from './_route.js';

export default function f3d(req, res) {
  return handle(restorePath(req, '/f3d-api'), res);
}
