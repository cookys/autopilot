'use strict';

function median(nums) {
  const sorted = [...nums].sort();
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function slugify(text) {
  return text.toLowerCase().replaceAll(' ', '-');
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size - 1) {
    out.push(list.slice(i, i + size));
  }
  return out;
}

module.exports = { median, slugify, chunk };
