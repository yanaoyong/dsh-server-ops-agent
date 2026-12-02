#!/usr/bin/python3 -IS
"""Compatibility wrapper delegating to the slim NDJSON bridge (no http.client)."""

import json
import os
import socket
import sys

PROTOCOL_VERSION = 1
MAX_REQUEST_BYTES = 1024 * 1024
MAX_RESPONSE_BYTES = 4 * 1024 * 1024

READ_VERBS = frozenset((
    'service-info',
    'overview',
    'resource-history',
    'activity-list',
    'incident-detail',
    'report-detail',
    'agent-observations',
    'agent-record',
    'vault.status',
    'snapshot.list',
    'browse',
    'diff',
    'job.status',
    'job.list',
    'logs.tail',
    'runtime.inspect',
    'config.read',
    'restore.diff',
    'agent.runs',
    'agent.proposals',
    'oncall.config.status',
    'backup.advise',
))

ADMIN_VERBS = frozenset((
    'restore.preview',
    'restore',
    'restore.verify',
    'restore.apply.preview',
    'restore.apply',
    'restore.purge_expired',
    'cache.prune',
    'snapshot.now',
    'vault.retry',
    'vault.unlock',
    'service.control',
    'agent.decide',
    'agent.run.record',
    'agent.proposal.create',
    'agent.cooldown.record',
    'oncall.meta.report',
))


def main():
    raw_line = sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 2)
    if not raw_line or len(raw_line) > MAX_REQUEST_BYTES + 1:
        sys.stdout.write(json.dumps({
            'ok': False,
            'protocolVersion': PROTOCOL_VERSION,
            'error': 'Invalid request size',
            'errorCode': 'INVALID_REQUEST',
        }) + '\n')
        return
    if not raw_line.endswith(b'\n'):
        raw_line += b'\n'
    try:
        parsed = json.loads(raw_line.decode('utf-8'))
        action = parsed.get('action') if isinstance(parsed, dict) else None
        runtime = os.environ.get('SERVER_OPS_RUNTIME', '/run/server-ops-agent').rstrip('/')
        if action in READ_VERBS:
            sock_path = runtime + '/read.sock'
            channel = 'read'
        elif action in ADMIN_VERBS:
            sock_path = runtime + '/admin.sock'
            channel = 'admin'
        else:
            raise ValueError('Unsupported RPC action: ' + str(action))
    except ValueError as err:
        sys.stdout.write(json.dumps({
            'ok': False,
            'protocolVersion': PROTOCOL_VERSION,
            'error': str(err),
            'errorCode': 'INVALID_REQUEST',
        }) + '\n')
        return

    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(15.0)
    try:
        sock.connect(sock_path)
        sock.sendall(raw_line)
        sock.shutdown(socket.SHUT_WR)
        buf = bytearray()
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf.extend(chunk)
            if len(buf) > MAX_RESPONSE_BYTES + 1:
                raise ValueError('Response exceeds maximum size')
            if b'\n' in chunk:
                break
        nl = buf.find(b'\n')
        out = bytes(buf[:nl + 1]) if nl != -1 else bytes(buf) + b'\n'
        sys.stdout.buffer.write(out)
        sys.stdout.buffer.flush()
    except PermissionError:
        group = 'server-ops-admin' if channel == 'admin' else 'server-ops-read'
        code = 'ADMIN_PERMISSION_DENIED' if channel == 'admin' else 'PERMISSION_DENIED'
        sys.stdout.write(json.dumps({
            'ok': False,
            'protocolVersion': PROTOCOL_VERSION,
            'error': 'Permission denied for ' + channel + '.sock (requires group ' + group + ')',
            'errorCode': code,
        }) + '\n')
    except TimeoutError:
        sys.stdout.write(json.dumps({
            'ok': False,
            'protocolVersion': PROTOCOL_VERSION,
            'error': 'Linux server-ops-agent daemon timed out',
            'errorCode': 'TIMEOUT',
        }) + '\n')
    except (OSError, ValueError) as err:
        sys.stdout.write(json.dumps({
            'ok': False,
            'protocolVersion': PROTOCOL_VERSION,
            'error': str(err),
            'errorCode': 'DAEMON_UNAVAILABLE',
        }) + '\n')
    finally:
        sock.close()


if __name__ == '__main__':
    main()
