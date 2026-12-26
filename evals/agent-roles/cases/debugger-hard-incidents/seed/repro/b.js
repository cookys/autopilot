'use strict';
const { login, getSession } = require('../app');
const token = login('user-1', 1000);
const session = getSession('user-1', 31000);
console.log('token: ' + token);
console.log('session after 30s: ' + JSON.stringify(session));
