// Shared by the Vercel functions in this folder (files starting with _ are not
// deployed as functions). vercel.json rewrites public paths such as
// /f3d-api/auth/login to /api/f3d?__p=auth/login; this restores the path the
// original Node servers expect (/auth/login) before handing the request over.
export function restorePath(req, prefix = '') {
  const u = new URL(req.url, 'http://x');
  const p = u.searchParams.get('__p');
  if (p !== null) {
    u.searchParams.delete('__p');
    const q = u.searchParams.toString();
    req.url = '/' + p.replace(/^\/+/, '') + (q ? '?' + q : '');
  } else if (prefix && req.url.startsWith(prefix)) {
    req.url = req.url.slice(prefix.length) || '/';
  }
  return req;
}
