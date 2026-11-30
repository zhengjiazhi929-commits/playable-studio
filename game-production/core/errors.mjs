export function problem(status, message, code = 'INVALID_REQUEST') {
  return Object.assign(new Error(message), { status, code });
}
