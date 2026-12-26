'use strict';
function contains(start, end, ts) {
  return ts >= start && ts <= end;
}
function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}
module.exports = { contains, overlaps };
