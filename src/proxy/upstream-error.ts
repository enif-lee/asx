import { isContextOverflowMessage } from './types.js';

/** Return the client's wire error; stored upstream credential failures are 502s. */
export function upstreamErrorResponse(family: string | undefined, upstreamStatus: number, message: string): { status: number; body: unknown } {
  if ((upstreamStatus === 400 || upstreamStatus === 413) && isContextOverflowMessage(message)) {
    if (family === 'messages') return { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${message}` } } };
    if (family === 'generateContent') return { status: 400, body: { error: { code: 400, message: `The input token count exceeds the maximum number of tokens allowed. ${message}`, status: 'INVALID_ARGUMENT' } } };
    return { status: 400, body: { error: { message, type: 'invalid_request_error', code: 'context_length_exceeded' } } };
  }
  const status = upstreamStatus === 401 || upstreamStatus === 403 ? 502
    : upstreamStatus >= 400 ? upstreamStatus : 502;
  if (family === 'messages') {
    const type = status === 400 ? 'invalid_request_error'
      : status === 404 ? 'not_found_error'
        : status === 413 ? 'request_too_large'
          : status === 429 ? 'rate_limit_error'
            : status === 503 || status === 529 ? 'overloaded_error' : 'api_error';
    return { status, body: { type: 'error', error: { type, message } } };
  }
  if (family === 'generateContent') {
    const gstatus = status === 429 ? 'RESOURCE_EXHAUSTED' : status === 400 ? 'INVALID_ARGUMENT' : status === 404 ? 'NOT_FOUND' : status === 503 ? 'UNAVAILABLE' : 'INTERNAL';
    return { status, body: { error: { code: status, message, status: gstatus } } };
  }
  const type = status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'server_error' : 'invalid_request_error';
  return { status, body: { error: { message, type, code: status === 429 ? 'rate_limit_exceeded' : null } } };
}
