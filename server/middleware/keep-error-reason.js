// Cloudflare swaps the body of every 502 and 504 our server sends for a page of its own, so staff
// read "Request failed (502)" where the route had given the reason. Staff answers with those two
// statuses leave as 503, which Cloudflare passes through untouched.
function keepErrorReason(req, res, next) {
  const writeHead = res.writeHead;
  res.writeHead = function writeHeadKeepingReason(status, ...rest) {
    return writeHead.call(this, status === 502 || status === 504 ? 503 : status, ...rest);
  };
  next();
}

module.exports = { keepErrorReason };
