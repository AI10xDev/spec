#!/usr/bin/env python3
"""Cron's systemd unit calls the owning backend. Never launches an agent directly."""
import argparse
import ipaddress
import json
import os
import stat
import sys
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError('Redirects are not permitted')


def config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        meta = os.fstat(stream.fileno())
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid()
                or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_nlink != 1 or meta.st_size > 16384):
            raise ValueError('Config must be owned, private, unlinked and bounded')
        value = json.loads(stream.read(16385))
    if set(value) != {'backend_url', 'token'}:
        raise ValueError('Invalid config fields')
    url, token = value['backend_url'], value['token']
    if not isinstance(url, str) or not isinstance(token, str) or not token or len(token) > 4096:
        raise ValueError('Invalid config values')
    if any(ord(c) < 33 or ord(c) > 126 for c in token) or any(ord(c) < 33 for c in url):
        raise ValueError('Control characters not permitted')
    parsed = urllib.parse.urlsplit(url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('', '/'):
        raise ValueError('Provide only the backend origin')
    loopback = parsed.hostname == 'localhost'
    try:
        loopback = loopback or ipaddress.ip_address(parsed.hostname).is_loopback
    except ValueError:
        pass
    if not parsed.hostname or (parsed.scheme != 'https' and not (parsed.scheme == 'http' and loopback)):
        raise ValueError('Use HTTPS or loopback HTTP')
    return url.rstrip('/') + '/api/maintenance/tick', token


def dispatch(path):
    url, token = config(path)
    request = urllib.request.Request(url, data=b'{}', method='POST', headers={
        'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
    })
    # Do not leak backend credentials through environment proxies or redirects.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=45) as response:
        body = response.read(512 * 1024 + 1)
        if response.status != 200 or len(body) > 512 * 1024:
            raise ValueError('Dispatch response invalid')
        value = json.loads(body)
        if not isinstance(value, dict) or 'session' not in value:
            raise ValueError('Invalid backend response')
    # Findings and backend errors may contain private source. Never log response bodies.
    print('Maintenance tick acknowledged; inspect session state in Performance.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    args = parser.parse_args()
    try:
        dispatch(args.config)
    except Exception:
        print('Maintenance dispatch failed; inspect backend/config privately. No fallback launched.', file=sys.stderr)
        sys.exit(1)
