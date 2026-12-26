'use strict';
const { loadAccount, saveAccount } = require('./store');
const { acquireOne } = require('./locks');
async function transferFunds(fromId, toId, cents) {
  const releaseFrom = await acquireOne(fromId);
  const releaseTo = await acquireOne(toId);
  try {
    const from = loadAccount(fromId);
    const to = loadAccount(toId);
    if (from.balance < cents) throw new Error('insufficient funds');
    from.balance -= cents;
    to.balance += cents;
    saveAccount(from);
    saveAccount(to);
    return { ok: true, from: from.balance, to: to.balance };
  } finally {
    releaseTo();
    releaseFrom();
  }
}
function quoteTransfer(fromId, toId, cents) {
  return { from: fromId, to: toId, cents, fee: 0 };
}
function estimateFee(cents) { return cents > 100000 ? 50 : 0; }
module.exports = { transferFunds, quoteTransfer, estimateFee };
