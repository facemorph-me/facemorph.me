// The retired API's hosts on Cloudflare (fm-9dz): the hosted API, its photo encoder and the API's documentation site.
// Until switch-off (OFF_AT) every request still goes to its origin, unchanged, and gains the standard Deprecation,
// Sunset and Link headers; HTML pages also get a bar and a popup with the date and the self-host steps. From OFF_AT the
// Worker answers every request itself and never contacts an origin, so nothing then depends on the API's machine
// (triton, offline from that day) or on GitHub Pages: 410 Gone, as an HTML page, JSON, or a notice image for the image
// endpoints, so a site embedding API images shows its visitors what happened.
// MODE (a Worker variable) overrides the clock: 'notice' keeps the origin, 'off' switches off now; unset or 'auto'
// follows OFF_AT.
import {
  ANNOUNCED_AT,
  OFF_AT,
  OFF_DATE,
  RETIREMENT,
  offJson,
  offPageHtml,
  offSvg,
  popupHtml,
} from './notice.mjs';

export const HOSTS = new Set(['api.facemorph.me', 'e4e.facemorph.me', 'checkface.facemorph.me']);
/** names.facemorph.me is shut down (operator, 30 November 2026): its names now live at facemorph.me/names/. */
export const NAMES = 'names.facemorph.me';
export const NAMES_TARGET = 'https://facemorph.me/names/';
const DOCS = 'checkface.facemorph.me';
const JSON_PATHS = /^\/(api\/(encodeimage|hashdata|registerlatent|queue)|status)(\/|$)/;
const VIDEO_PATHS = /^\/api\/mp4(\/|$)/;

export const switchedOff = (env, now) =>
  env?.MODE === 'off' ? true : env?.MODE === 'notice' ? false : now >= OFF_AT;

/** RFC 9745 Deprecation, RFC 8594 Sunset, and Link to the explanation; exposed to cross-origin scripts. */
export function noticeHeaders(headers) {
  headers.set('Deprecation', `@${Math.floor(ANNOUNCED_AT / 1000)}`);
  headers.set('Sunset', new Date(OFF_AT).toUTCString());
  headers.append(
    'Link',
    `<${RETIREMENT}>; rel="sunset"; type="text/html", <${RETIREMENT}>; rel="deprecation"; type="text/html"`,
  );
  const exposed = headers.get('Access-Control-Expose-Headers');
  headers.set(
    'Access-Control-Expose-Headers',
    [exposed, 'Deprecation', 'Sunset', 'Link'].filter(Boolean).join(', '),
  );
  return headers;
}

/** What the hosts answer after switch-off, chosen by path and Accept. Never fetches. */
export function offResponse(request) {
  const url = new URL(request.url);
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Deprecation, Sunset, Link',
  };
  if (request.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Max-Age': '86400',
      },
    });
  const headers = noticeHeaders(new Headers({ ...cors, 'Cache-Control': 'public, max-age=3600' }));
  if (url.pathname === '/robots.txt') {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    return new Response('User-agent: *\nDisallow: /api/\n', { status: 200, headers });
  }
  const accept = request.headers.get('Accept') ?? '';
  const api = url.hostname !== DOCS && url.pathname.startsWith('/api/');
  let body, type;
  if (url.hostname !== DOCS && JSON_PATHS.test(url.pathname)) {
    body = JSON.stringify(offJson());
    type = 'application/json';
  } else if (api && VIDEO_PATHS.test(url.pathname)) {
    body = `${offJson().message}\n`;
    type = 'text/plain; charset=utf-8';
  } else if (api || (/image\//.test(accept) && !/text\/html/.test(accept))) {
    body = offSvg();
    type = 'image/svg+xml';
  } else if (/application\/json/.test(accept) && !/text\/html/.test(accept)) {
    body = JSON.stringify(offJson());
    type = 'application/json';
  } else {
    body = offPageHtml();
    type = 'text/html; charset=utf-8';
  }
  headers.set('Content-Type', type);
  return new Response(request.method === 'HEAD' ? null : body, { status: 410, headers });
}

/** Before switch-off: the origin's response with the notice headers, and the popup on HTML pages. */
export async function noticeResponse(request, { fetchImpl = fetch, Rewriter } = {}) {
  let origin;
  try {
    origin = await fetchImpl(request);
  } catch {
    // The origin is unreachable before the date: say so, with the date and where to go.
    const headers = noticeHeaders(
      new Headers({
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      }),
    );
    return new Response(
      `The FaceMorph API is not answering right now. It switches off for good on ${OFF_DATE}: ${RETIREMENT}\n`,
      { status: 502, headers },
    );
  }
  const response = new Response(origin.body, origin);
  noticeHeaders(response.headers);
  const html = /text\/html/i.test(response.headers.get('Content-Type') ?? '');
  if (!html || !Rewriter || request.method === 'HEAD') return response;
  let placed = false;
  const popup = popupHtml();
  return new Rewriter()
    .on('body', {
      element(element) {
        element.prepend(popup, { html: true });
        placed = true;
      },
    })
    .onDocument({
      end(end) {
        if (!placed) end.append(popup, { html: true }); // a page without <body>, such as the API root
      },
    })
    .transform(response);
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).hostname === NAMES)
      return new Response(null, {
        status: 302,
        headers: { Location: NAMES_TARGET, 'Cache-Control': 'public, max-age=3600' },
      });
    if (!HOSTS.has(new URL(request.url).hostname))
      return new Response('Not a retired FaceMorph host.\n', { status: 404 });
    if (switchedOff(env, Date.now())) return offResponse(request);
    return noticeResponse(request, { Rewriter: globalThis.HTMLRewriter });
  },
};
