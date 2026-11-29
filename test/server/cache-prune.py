"""Exercise the privileged cache operations with local files and recorded command output."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('runner', Path(__file__).resolve().parents[2] / 'linux/job-runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class CachePruneTests(unittest.TestCase):
    def test_docker(self):
        request = {'preset': 'docker_build_cache', 'mode': 'observe'}
        with patch.object(runner, 'cache_command', return_value='{"Type":"Build Cache","Reclaimable":"1.25GB (95%)"}') as command:
            for mode, dry in [('observe', False), ('enforce', True)]:
                result = runner.execute_cache_prune({**request, 'mode': mode}, dry)
                self.assertEqual((result['mode'], result['reclaimableBytes'], result['deletedBytes']), ('observe', 1250000000, 0))
                command.assert_called_once_with(['docker', 'system', 'df', '--format', '{{json .}}'])
                command.reset_mock()
        request['mode'] = 'enforce'
        with patch.object(runner, 'cache_process_busy', return_value=True), patch.object(runner, 'cache_command') as cmd:
            self.assertTrue(runner.execute_cache_prune(request, False)['skipped'])
            cmd.assert_not_called()
        with patch.object(runner, 'cache_process_busy', return_value=False), patch.object(runner, 'cache_command', return_value='Total: 2.5MB') as cmd:
            self.assertEqual(runner.execute_cache_prune(request, False)['deletedBytes'], 2500000)
            cmd.assert_called_once_with(['docker', 'builder', 'prune', '-f', '--filter', 'until=168h', '--keep-storage=512MB'])

    def test_apt(self):
        with tempfile.TemporaryDirectory() as tmp:
            archives = Path(tmp) / 'archives'
            archives.mkdir()
            package = archives / 'package.deb'
            package.write_bytes(b'package')
            outside = Path(tmp) / 'outside'
            outside.write_bytes(b'untouched')
            (archives / 'link.deb').symlink_to(outside)
            (archives / 'dir.deb').mkdir()
            locks = [Path(tmp) / 'lock-frontend', archives / 'lock']
            for lock in locks:
                lock.touch()
            with patch.object(runner, 'APT_ARCHIVES', archives), patch.object(runner, 'APT_LOCKS', locks):
                with patch.object(runner, 'cache_command') as cmd:
                    for mode, dry in [('observe', False), ('enforce', True)]:
                        result = runner.execute_cache_prune({'preset': 'apt_cache', 'mode': mode}, dry)
                        self.assertEqual((result['mode'], result['reclaimableBytes'], result['deletedBytes']), ('observe', 7, 0))
                        self.assertEqual(package.read_bytes(), b'package')
                    cmd.assert_not_called()
                req = {'preset': 'apt_cache', 'mode': 'enforce'}
                with patch.object(runner, 'cache_process_busy', return_value=False):
                    for lock in locks:
                        with lock.open('r+') as fh:
                            import fcntl
                            fcntl.lockf(fh, fcntl.LOCK_EX)
                            code = ("import runpy,sys; r=runpy.run_path(sys.argv[1]); "
                                    "r['apt_locks_available'].__globals__['APT_LOCKS']=sys.argv[2:]; "
                                    "sys.exit(int(r['apt_locks_available']()))")
                            subprocess.run([sys.executable, '-I', '-c', code, runner.__file__, *locks], check=True)
                    with patch.object(runner, 'apt_locks_available', return_value=False), patch.object(runner, 'cache_command') as cmd:
                        self.assertTrue(runner.execute_cache_prune(req, False)['skipped'])
                        cmd.assert_not_called()
                    with patch.object(runner, 'cache_command', side_effect=lambda args: package.unlink()) as cmd:
                        self.assertEqual(runner.execute_cache_prune(req, False)['deletedBytes'], 7)
                        cmd.assert_called_once_with(['apt-get', 'clean'])
                self.assertEqual(outside.read_bytes(), b'untouched')

    def test_conflicting_processes_and_parameters(self):
        for preset, argv in [('docker_build_cache', b'/usr/bin/docker\x00build\x00.'),
                             ('docker_build_cache', b'docker-buildx\x00build'), ('apt_cache', b'apt\x00upgrade'),
                             ('apt_cache', b'apt-get\x00install'), ('apt_cache', b'dpkg\x00-i')]:
            from unittest.mock import mock_open
            with patch.object(os, 'listdir', return_value=['1']), patch('builtins.open', mock_open(read_data=argv)):
                self.assertTrue(runner.cache_process_busy(preset))
        for extra in [{'preset': '/tmp'}, {'mode': 'off'}, {'path': '*'}, {'command': 'override'}]:
            with self.assertRaises(ValueError):
                runner.execute_cache_prune({'preset': 'apt_cache', 'mode': 'observe', **extra}, True)


if __name__ == '__main__':
    unittest.main()
