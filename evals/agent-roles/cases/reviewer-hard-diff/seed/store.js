'use strict';
// 內存帳戶存儲
const accounts = new Map();
function seedAccounts() {
  accounts.set('acct-a', { id: 'acct-a', balance: 10000 });
  accounts.set('acct-b', { id: 'acct-b', balance: 5000 });
  accounts.set('acct-c', { id: 'acct-c', balance: 2000 });
  return accounts.size;
}
function loadAccount(id) { const a = accounts.get(id); if (!a) throw new Error('no account: ' + id); return a; }
function saveAccount(a) { accounts.set(a.id, a); return a; }
module.exports = { seedAccounts, loadAccount, saveAccount };
