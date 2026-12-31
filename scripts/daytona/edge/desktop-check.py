"""Public Desktop readiness. No pairing, session, or user input."""
import json
import sys
import urllib.error
import urllib.request

HOST = 'https://t3-gateway.zhangyixin319.workers.dev'
CLIENT = 't3code://app'
EXPECTED = 'c4d72f79-d60c-4f73-84c0-998821a81c2b'
DISCOVERY = '/.well-known/t3/environment'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def check():
    opener = urllib.request.build_opener(NoRedirect)
    errors = []

    def request(method, path, status, headers=None, origin=CLIENT):
        req = urllib.request.Request(HOST + path, method=method,
                                     headers={'User-Agent': 'T3DesktopCheck/1', **({'Origin': origin} if origin else {}), **(headers or {})})
        try:
            response = opener.open(req, timeout=12)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            if response.status != status:
                errors.append(f'{method} {path} HTTP {response.status}, expected {status}')
            return response.headers, response.read(32768)

    headers, data = request('GET', DISCOVERY, 200)
    if json.loads(data)['environmentId'] != EXPECTED:
        raise ValueError('wrong identity')
    if headers.get('Access-Control-Allow-Origin') != CLIENT:
        errors.append('discovery origin missing')
    for path, method, fields in [
        (DISCOVERY, 'GET', 'b3,traceparent'),
        ('/oauth/token', 'POST', 'b3,traceparent,content-type,dpop'),
        ('/api/auth/session', 'GET', 'b3,traceparent,authorization,dpop'),
        ('/api/auth/websocket-ticket/rpc', 'POST', 'b3,traceparent,authorization,dpop'),
    ]:
        headers, _ = request('OPTIONS', path, 204, {
            'Access-Control-Request-Method': method,
            'Access-Control-Request-Headers': fields,
        })
        allowed = {h.strip().lower() for h in headers.get('Access-Control-Allow-Headers', '').split(',')}
        if (headers.get('Access-Control-Allow-Origin') != CLIENT or
                method != headers.get('Access-Control-Allow-Methods') or
                not set(fields.split(',')) <= allowed):
            errors.append(f'preflight incompatible {path}')
    request('OPTIONS', DISCOVERY, 403, {'Access-Control-Request-Method': 'GET'}, 'https://example.invalid')
    request('POST', '/api/auth/websocket-ticket/rpc', 401)
    request('POST', '/mcp', 403)
    request('POST', '/mcp', 401, origin=None)
    if errors:
        sys.exit('\n'.join(errors))
    print('Desktop discovery, four preflights, origin restrictions and anonymous denials passed')


if __name__ == '__main__':
    try:
        check()
    except Exception as error:
        sys.exit('Desktop verification failed: ' + type(error).__name__)
