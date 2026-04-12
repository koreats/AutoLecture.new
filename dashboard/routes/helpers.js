function sendJSON(res, data, status = 200) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

function defaultErrorCode(status) {
  if (status === 400) return "BAD_REQUEST";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 422) return "UNPROCESSABLE_ENTITY";
  if (status === 503) return "SERVICE_UNAVAILABLE";
  return "INTERNAL_ERROR";
}

function sendError(res, message, status = 400, details = undefined, code = undefined) {
  const payload = { error: message };
  payload.code = code || defaultErrorCode(status);
  if (details !== undefined) {
    payload.details = details;
  }
  sendJSON(res, payload, status);
}

module.exports = {
  defaultErrorCode,
  sendJSON,
  sendError
};
