'use strict';
function title(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
function slug(s) { return s.toLowerCase().replace(/\s+/g, '-'); }
module.exports = { title, slug };
