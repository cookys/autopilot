'use strict';
const { toCents } = require('./shared');

let seq = 0;

function makeIdempotencyKey(post) {
  seq += 1;
  return 'inv:' + post.ref + ':' + seq;
}

async function postWithRetry(post, attempts, send) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const key = makeIdempotencyKey(post);
      const res = await send(key, post);
      return { ok: true, key, response: res };
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

async function postInvoice(invoice, send) {
  const cents = toCents(invoice.amount).value;
  return postWithRetry({ ref: invoice.ref, cents }, 3, send);
}

function quoteInvoice(invoice) {
  const cents = toCents(invoice.amount).value;
  return { ref: invoice.ref, cents, currency: 'TWD' };
}

module.exports = { makeIdempotencyKey, postWithRetry, postInvoice, quoteInvoice };
