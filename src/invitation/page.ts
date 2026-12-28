// GET /u/<CODE>: what an invitation link opens in the browser of the phone (RF-04). It is public and has no session, so it
// asks the database nothing: whether the code exists is only said inside the application, which limits the attempts.
import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { CODE_ALPHABET } from '../institutions/join-codes.js';

const CODE = new RegExp(`^[${CODE_ALPHABET}]{6}$`, 'i');

// Colours of design/tokens.ts of the application. In rem, so the letter size of the phone is respected; what is already large
// stops at the width of the screen (vw), so a large letter does not cut the code or a word in two.
const STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:2rem 20px;background:#0E1430;color:#fff;font:1rem/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
main{max-width:26rem;margin:0 auto}
.brand{margin:0 0 1.5rem;font-weight:700;font-size:1.25rem;color:#F2A93B}
h1{margin:0 0 1.5rem;font-size:min(1.75rem,10vw);line-height:1.2}
.card{padding:22px;border-radius:28px;background:#fff;color:#0E1430;box-shadow:0 6px 0 #C9CEDD;text-align:center}
.card p{margin:0;color:#4A5370}
.card .code{margin:.25rem 0 1.25rem;color:#0E1430;font-size:min(2.25rem,11vw);font-weight:700;line-height:1.2;white-space:nowrap;letter-spacing:.15em;text-indent:.15em}
.button{display:block;padding:1rem .75rem;border-radius:28px;background:#F2A93B;color:#0E1430;font-size:min(1rem,6.5vw);box-shadow:0 4px 0 #C17A14;font-weight:700;text-decoration:none;text-transform:uppercase}
.button:active{transform:translateY(4px);box-shadow:none}
.button:focus-visible{outline:3px solid #0E1430;outline-offset:3px}
h2{margin:2rem 0 .5rem;font-size:1.125rem}
.help{margin:0;color:#B4BBD8}
`;

const HEADERS = {
  // Nothing but its own style: no scripts, images, forms nor frames.
  'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
};

const page = (title: string, content: string) => `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Memora</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="brand">Memora</p>
<h1>${title}</h1>
${content}
</main>
</body>
</html>
`;

const invitation = (code: string) =>
  page(
    'Te invitaron a una sección',
    `<div class="card">
<p>Código</p>
<p class="code">${code}</p>
<a class="button" href="memora://u/${code}">Abrir en Memora</a>
</div>
<h2>¿No se abre?</h2>
<p class="help">Quizás todavía no tienes la aplicación en este teléfono. Pídele el instalador a tu profesor y, cuando la tengas, vuelve a abrir este enlace. También puedes entrar en Memora, buscar «Unirme a una sección» y escribir el código.</p>`,
  );

const WRONG = page(
  'Este enlace no está completo',
  '<p class="help">El código de una sección tiene 6 letras y números. Pídele a tu profesor que te envíe el enlace otra vez.</p>',
);

/** Nothing received is written unless it has the exact form of a code, so there is no text to escape. */
export const invitationPage: RequestHandler<{ code: string }> = (req, res) => {
  const { code } = req.params;
  const isCode = CODE.test(code);
  res.status(isCode ? 200 : 404).set(HEADERS).type('html').send(isCode ? invitation(code.toUpperCase()) : WRONG);
};
