"""Robot-server client (localhost:31950, Opentrons 8.7 HTTP API) for the one
maintenance run a Step Program run owns (spec §7.1, §7.2).

Every request carries `opentrons-version: *`. Commands go to
POST /maintenance_runs/{id}/commands {data:{commandType, params, intent:'setup'}};
the robot answers 201 even for a failed command, so data.status is read.
"""
import logging
import time

from http_util import LinkError, error_text, urllib_http

TERMINAL_RUN = ('succeeded', 'failed', 'stopped')
CMD_DONE = ('succeeded', 'failed')
COMMAND_TIMEOUT_MS = 120000
log = logging.getLogger('ot2-step-runner')
# A command status read is only a read: one that gets no answer is asked again
# until the robot has been silent this long (0.6.2; B07 2026-12-09: the robot
# server answered nothing for ~10 s while the SD card was backed up, and a single
# 10 s timeout failed the run). 0.6.5: 120 s, the same as a command's own limit
# (B07 2026-12-09 21:47: the system log stalled 34 s on the SD card and the robot
# server, which writes every line to it, froze with it, then answered again).
READ_SILENT_LIMIT_S = 120.0
READ_RETRY_PAUSE_S = 0.5
# Status polls (0.6.7). Every GET costs the robot server an access-log line and SQL log lines in
# journald, and B07's SD card stalls under that load (2026-12-09/10). A command the robot goes idle
# after (a flush) is read every 50 ms for its first second, so a short command is seen as soon as
# before, then every 100 ms. A command with others queued behind it (the lookahead window) is read
# every 100 ms, then 200 ms after 0.5 s: the queue keeps the robot moving while it is seen.
POLL_FLUSH = (0.05, 1.0, 0.1)    # (interval, for the first s, then interval)
POLL_QUEUED = (0.1, 0.5, 0.2)


class RobotError(RuntimeError):
    pass


class CommandFailed(RobotError):
    def __init__(self, command_type, detail, command=None):
        RobotError.__init__(self, '%s failed: %s' % (command_type, detail))
        self.command = command or {}
        self.command_type = command_type


class RunGone(CommandFailed):
    """The robot answered that our maintenance run is gone or not current (0.3.12):
    404 on the run's commands (MaintenanceRunNotFound / RunNotFound), or 409 with one
    of RUN_GONE_IDS. The executor confirms with GET /maintenance_runs/current_run and
    then ends the run as Robot Taken Over."""
    def __init__(self, command_type, detail, status, error_id=None):
        CommandFailed.__init__(self, command_type, detail)
        self.status = status
        self.error_id = error_id


# 409 error ids that say the maintenance run is no longer the robot's current run.
RUN_GONE_IDS = ('RunNotCurrent', 'RunStopped', 'MaintenanceRunNotFound', 'RunNotFound')


def _error_id(r):
    b = r.json if r is not None else None
    errs = b.get('errors') if isinstance(b, dict) else None
    if isinstance(errs, list) and errs and isinstance(errs[0], dict):
        return errs[0].get('id') or errs[0].get('errorId')
    return None


def _run_gone(r):
    return r.status == 404 or (r.status == 409 and _error_id(r) in RUN_GONE_IDS)


class Robot(object):
    def __init__(self, base_url='http://localhost:31950', http=None, sleep=None, clock=None):
        self.base = base_url.rstrip('/')
        self._http = http or urllib_http
        self._sleep = sleep or time.sleep
        self._clock = clock or time.time
        self.run_id = None
        self.read_retries = 0

    # ── raw ──────────────────────────────────────────────────────────────
    def _req(self, method, path, body=None, timeout=10.0):
        return self._http(method, self.base + path, body, {'opentrons-version': '*'}, timeout)

    # ── reads ────────────────────────────────────────────────────────────
    def health(self):
        r = self._req('GET', '/health', timeout=5.0)
        if not r.ok or not isinstance(r.json, dict):
            raise RobotError('Robot Health Unreadable')
        return r.json

    def health_subset(self):
        h = self.health()
        return {k: h.get(k) for k in ('api_version', 'system_version', 'robot_serial', 'name')}

    def active_protocol_run(self):
        """The current protocol run that is not terminal, or None."""
        r = self._req('GET', '/runs')
        if not r.ok:
            raise RobotError('Robot Runs Unreadable')
        for run in (r.json or {}).get('data') or []:
            if run.get('current') and run.get('status') not in TERMINAL_RUN:
                return run
        return None

    def latest_protocol_run(self):
        """0.3.12: the newest protocol run ({id, createdAt, status}) or None. One page of one
        run (GET /runs?pageLength=1, the robot server's newest-first paging), never the list."""
        r = self._req('GET', '/runs?pageLength=1', timeout=5.0)
        if not r.ok:
            raise RobotError('Robot Runs Unreadable')
        runs = [x for x in ((r.json or {}).get('data') or []) if isinstance(x, dict)]
        if not runs:
            return None
        return max(runs, key=lambda x: str(x.get('createdAt') or ''))

    def motors_engaged(self):
        """0.3.12: GET /motors/engaged -> {'x': True, 'y': True, ...}."""
        r = self._req('GET', '/motors/engaged', timeout=5.0)
        if not r.ok or not isinstance(r.json, dict):
            raise RobotError('Robot Motors Unreadable')
        out = {}
        for k, v in r.json.items():
            out[str(k).lower()] = bool(v.get('enabled')) if isinstance(v, dict) else bool(v)
        return out

    def instruments(self):
        """0.3.7: the pipettes on the mounts, [{'mount', 'name'}] (GET /instruments)."""
        r = self._req('GET', '/instruments', timeout=5.0)
        if not r.ok:
            raise RobotError('Robot Instruments Unreadable')
        out = []
        for i in (r.json or {}).get('data') or []:
            if i.get('mount') in ('left', 'right') and i.get('instrumentName'):
                out.append({'mount': i['mount'], 'name': i['instrumentName']})
        return out

    def current_maintenance_run(self):
        """The id of the robot's maintenance run, or None."""
        r = self._req('GET', '/maintenance_runs/current_run')
        if r.status == 404:
            return None
        if not r.ok:
            raise RobotError('Robot Maintenance Run Unreadable')
        return ((r.json or {}).get('data') or {}).get('id')

    def maintenance_run_commands(self, run_id, n=20):
        """0.3.8: the last n commands of a maintenance run (the robot's newest page)."""
        r = self._req('GET', '/maintenance_runs/%s/commands?pageLength=%d' % (run_id, n), timeout=5.0)
        if r.status == 404:
            return []
        if not r.ok:
            raise RobotError('Robot Maintenance Run Commands Unreadable')
        return (r.json or {}).get('data') or []

    # ── the run ──────────────────────────────────────────────────────────
    def create_maintenance_run(self):
        """Preflight saw no maintenance run, so one that appears after a failed
        create is ours. A 5xx is retried once after 1.5 s, as BIMS's
        openMaintenanceRun does (B07 2026-11-06: the server crashed on the create
        and the same request worked seconds later)."""
        r = self._req('POST', '/maintenance_runs', {'data': {}}, timeout=30.0)
        if r.status >= 500:
            self._sleep(1.5)
            cur = self.current_maintenance_run()
            if cur:
                self.run_id = cur
                return cur
            r = self._req('POST', '/maintenance_runs', {'data': {}}, timeout=30.0)
        if not r.ok:
            raise RobotError(error_text(r, 'Robot returned %d creating the maintenance run' % r.status))
        rid = ((r.json or {}).get('data') or {}).get('id')
        if not rid:
            raise RobotError('Robot did not return a maintenance run id')
        self.run_id = rid
        return rid

    def delete_maintenance_run(self, run_id=None):
        rid = run_id or self.run_id
        if not rid:
            return
        r = self._req('DELETE', '/maintenance_runs/%s' % rid, timeout=30.0)
        if not r.ok and r.status != 404:
            raise RobotError(error_text(r, 'Robot returned %d deleting the maintenance run' % r.status))
        if rid == self.run_id:
            self.run_id = None

    def add_labware_definition(self, definition):
        r = self._req('POST', '/maintenance_runs/%s/labware_definitions' % self.run_id, {'data': definition}, timeout=30.0)
        if not r.ok:
            raise RobotError(error_text(r, 'Robot returned %d adding a labware definition' % r.status))

    def add_labware_offset(self, definition_uri, slot, vector):
        body = {'data': {'definitionUri': definition_uri, 'location': {'slotName': str(slot)},
                         'vector': {'x': float(vector['x']), 'y': float(vector['y']), 'z': float(vector['z'])}}}
        r = self._req('POST', '/maintenance_runs/%s/labware_offsets' % self.run_id, body, timeout=30.0)
        if not r.ok:
            raise RobotError(error_text(r, 'Robot returned %d adding a labware offset' % r.status))

    # ── commands ─────────────────────────────────────────────────────────
    def _post_command(self, command_type, params, wait):
        q = '?waitUntilComplete=true&timeout=%d' % COMMAND_TIMEOUT_MS if wait else '?waitUntilComplete=false'
        body = {'data': {'commandType': command_type, 'params': params, 'intent': 'setup'}}
        sent_wall, t0 = time.time(), time.monotonic()
        r = self._req('POST', '/maintenance_runs/%s/commands%s' % (self.run_id, q), body,
                      timeout=(COMMAND_TIMEOUT_MS / 1000.0 + 10.0) if wait else 30.0)
        # When this runner sent it and had the reply (0.3.10): the robot's own
        # completedAt vs replyAt shows a slow robot server; replyAt vs the event's
        # at shows a slow runner.
        client = {'sentAt': _iso_wall(sent_wall), 'replyAt': _iso_wall(time.time()),
                  'httpMs': int(round((time.monotonic() - t0) * 1000))}
        if not r.ok:
            if _run_gone(r):
                raise RunGone(command_type, error_text(r, 'robot returned %d' % r.status), r.status, _error_id(r))
            raise CommandFailed(command_type, error_text(r, 'robot returned %d' % r.status))
        cmd = dict((r.json or {}).get('data') or {})
        cmd[CLIENT_KEY] = client
        return cmd

    def get_command(self, command_id):
        path = '/maintenance_runs/%s/commands/%s' % (self.run_id, command_id)
        first = self._clock()
        while True:
            try:
                r = self._req('GET', path)
                break
            except LinkError:
                if self._clock() - first >= READ_SILENT_LIMIT_S:
                    raise
                self.read_retries += 1
                log.warning('robot slow to answer a command read (%.1f s so far), asking again', self._clock() - first)
                self._sleep(READ_RETRY_PAUSE_S)
        if not r.ok:
            if _run_gone(r):
                raise RunGone('getCommand', error_text(r, 'robot returned %d' % r.status), r.status, _error_id(r))
            raise RobotError(error_text(r, 'Robot returned %d reading a command' % r.status))
        return (r.json or {}).get('data') or {}

    def wait_command(self, cmd, poll=POLL_FLUSH):
        """Poll until the command settles; returns the final command object.
        poll: (interval, fast for this many s, then interval), timed from the start of the wait."""
        fast_s, fast_for_s, slow_s = poll
        start = self._clock()
        while cmd.get('status') not in CMD_DONE:
            if not cmd.get('id'):
                raise RobotError('Robot command has no id')
            self._sleep(fast_s if self._clock() - start < fast_for_s else slow_s)
            client = cmd.get(CLIENT_KEY)
            cmd = dict(self.get_command(cmd['id']))
            if client:
                cmd[CLIENT_KEY] = dict(client, replyAt=_iso_wall(time.time()), polled=True)
        return cmd

    @staticmethod
    def check(cmd, command_type):
        if cmd.get('status') == 'failed':
            err = cmd.get('error') or {}
            detail = err.get('detail') or err.get('errorType') or 'unknown command failure'
            raise CommandFailed(command_type, detail, cmd)
        return cmd

    def command(self, command_type, params):
        """Send and wait until it settles. Raises CommandFailed on failure."""
        cmd = self._post_command(command_type, params, True)
        cmd = self.wait_command(cmd)
        return self.check(cmd, command_type)

    def enqueue(self, command_type, params):
        """Send without waiting (lookahead). The caller waits later."""
        return self._post_command(command_type, params, False)


CLIENT_KEY = '_client'


def _iso_wall(t):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def duration_ms(cmd):
    """completedAt - startedAt in ms (ISO strings), or None."""
    a, b = cmd.get('startedAt'), cmd.get('completedAt')
    if not a or not b:
        return None
    try:
        return int(round((_iso(b) - _iso(a)) * 1000))
    except Exception:
        return None


def _iso(s):
    from datetime import datetime
    s = str(s).replace('Z', '+00:00')
    # Python 3.10's fromisoformat takes 0, 3 or 6 fraction digits only.
    if '.' in s:
        head, rest = s.split('.', 1)
        frac = ''
        tail = ''
        for i, ch in enumerate(rest):
            if ch.isdigit():
                frac += ch
            else:
                tail = rest[i:]
                break
        s = head + '.' + (frac + '000000')[:6] + tail
    return datetime.fromisoformat(s).timestamp()


__all__ = ['Robot', 'RobotError', 'CommandFailed', 'RunGone', 'LinkError', 'duration_ms', 'POLL_FLUSH', 'POLL_QUEUED']
