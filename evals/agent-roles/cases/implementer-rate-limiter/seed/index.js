'use strict';
const { createClient } = require('./client');
const { History } = require('./history');

const VERSION = '1.4.0';

module.exports = { createClient, History, VERSION };
