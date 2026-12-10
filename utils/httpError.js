/** Throwable with an HTTP status, used by services so controllers can map errors without string matching. */
class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
module.exports = { HttpError };
