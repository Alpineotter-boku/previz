// Where the scene library lives.
//   on this computer (http://localhost:8090, server.py) -> '' : the local library in ./library
//   anywhere else (GitHub Pages)                         -> the Cloudflare Worker in front of the R2 bucket
// For testing, ?api=<url> overrides it for this browser tab (?api= with nothing goes back to the local library).
const ONLINE = 'https://previz-api.filmbybok.workers.dev';
const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
export const API_BASE_DEFAULT = local ? '' : ONLINE;
