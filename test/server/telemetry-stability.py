import importlib.util
from pathlib import Path
import threading
from unittest.mock import patch

linux = Path(__file__).resolve().parents[2] / 'linux'


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, linux / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load('runner', 'job-runner.py')
for kind, output, expected, check in [
    ('systemd', 'active', True, ['systemctl', 'is-active', 'demo']),
    ('container', 'false', False, ['docker', 'inspect', '--format', '{{.State.Running}}', 'demo']),
]:
    with patch.object(runner.time, 'sleep'), patch.object(runner, 'run_monitored_command',
            side_effect=[(0, '', ''), (0, output, '')]) as command:
        result = runner.execute_service_control({'targetType': kind, 'target': 'demo', 'operation': 'restart'}, False)
        assert result['verifiedActive'] is expected and result['verifyDetail']
        assert command.call_args.args[0] == check

probe = load('probe', 'probes/linux-probe.py')
started = []


def hang(item):
    started.append(threading.current_thread().daemon)
    threading.Event().wait()


assert probe._bounded_probe_results(range(5), hang, 2, 0.1) == {}
assert started == [True, True]
