'use strict';

// showcase-from-handin.js — the consumption end of the 「給操作員看：」 line.
//
// A hand-in text is written for the ticket; the showcase card is written for
// the operator. The one sentence that belongs on both is the standalone
// 「給操作員看：」 line (lib/operator-line.js is the single rule for reading
// and validating it), and the cover is the first image attachment. This
// module turns a hand-in text + its attachments into the SHOWCASE.json fields
// the publisher already consumes: `log[0]` is the card description and
// `images[0]` is the cover (portal intake `_showcase_meta` / pages
// `_card_thumb`). No new SHOWCASE.json field, no portal change.
//
// Contract:
//   showcaseMetaFromHandin(text, attachments) -> { log, images } | null
//     null when no VALID operator line exists: the card then shows no
//     description at all, and the caller must not invent one from the title.
//     log: the sentence first, then the hand-in's other non-empty lines
//          (operator lines excluded), capped at 5 entries.
//     images: image attachments only, in attachment order, capped at 4.
//   buildShowcaseSpec({ title, seat, updatedAt, handinText, attachments, entry })
//     -> a SHOWCASE.json object, or null when there is no valid operator line.
//   writeShowcaseSpec(root, spec) -> writes <root>/SHOWCASE.json (UTF-8 JSON).
//     Returns the path written. The caller owns pages/ and the attachment
//     files themselves.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');

const { LINE_RE, firstValidOperatorLine } = require('./operator-line');

const IMAGE_RE = /\.(?:png|jpe?g|gif|webp|svg|avif)$/i;
const LOG_MAX = 5;
const IMAGES_MAX = 4;

function showcaseMetaFromHandin(text, attachments) {
  const sentence = firstValidOperatorLine(text);
  if (sentence === null) return null;
  const rest = [];
  if (typeof text === 'string') {
    for (const line of text.split(/\r\n|\r|\n/)) {
      const trimmed = line.trim();
      if (!trimmed || LINE_RE.test(line)) continue;
      rest.push(trimmed);
    }
  }
  const log = [sentence].concat(rest).slice(0, LOG_MAX);
  const images = (Array.isArray(attachments) ? attachments : [])
    .filter((item) => typeof item === 'string' && IMAGE_RE.test(item.trim()))
    .map((item) => item.trim())
    .slice(0, IMAGES_MAX);
  return { log, images };
}

function buildShowcaseSpec({ title, seat, updatedAt, handinText, attachments, entry } = {}) {
  const meta = showcaseMetaFromHandin(handinText, attachments);
  if (meta === null) return null;
  const spec = {
    seat,
    title,
    updated_at: updatedAt,
    log: meta.log,
    images: meta.images,
  };
  if (typeof entry === 'string' && entry) spec.entry = entry;
  return spec;
}

function writeShowcaseSpec(root, spec) {
  const file = path.join(root, 'SHOWCASE.json');
  fs.writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return file;
}

module.exports = { showcaseMetaFromHandin, buildShowcaseSpec, writeShowcaseSpec };
