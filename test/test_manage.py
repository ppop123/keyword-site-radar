"""在临时源码和用户目录中验证服务生命周期，只监听随机回环端口。"""
import concurrent.futures
import http.client
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
APP = 'keyword-site-radar'
HOST = '127.0.0.1'


@unittest.skipUnless(sys.platform == 'darwin' and sys.version_info >= (3, 13), '需要 macOS 和 Python 3.13+')
class ManagedServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.source = self.base / 'release copy'
        self.home = self.base / ('temporary-user-' * 6)
        self.data = self.home / 'Library/Application Support/KeywordSiteRadar'
        self.env = dict(os.environ, HOME=str(self.home))
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            self.port = sock.getsockname()[1]
        self.assertNotIn(self.port, (8793, 18793))
        self.assertTrue((ROOT / 'manage.py').is_file(), '来源目录缺少 manage.py')
        for name in ('extension', 'data', 'service/web'):
            (self.source / name).mkdir(parents=True)
        shutil.copyfile(ROOT / 'manage.py', self.source / 'manage.py')
        for filename in ('extension/panel.html', 'extension/panel.js', 'extension/word-signals.js', 'service/web/index.html',
                         'service/web/words.html', 'data/public_suffix_list.dat'):
            (self.source / filename).write_text('test')
        (self.source / 'service/server.py').write_text("""
import json
import runtime
from http.server import BaseHTTPRequestHandler
def _load_psl():
    pass
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({'ok': True, 'app': 'keyword-site-radar',
                                     'version': runtime.VERSION}).encode())
""")
        self.release('0.3.0')
        self.addCleanup(self.command, 'stop')

    def release(self, version):
        (self.source / 'service/runtime.py').write_text(
            f"from pathlib import Path\nPORT = {self.port}\nVERSION = {version!r}\n"
            "DATA_DIR = Path.home() / 'Library/Application Support/KeywordSiteRadar'\n")
        (self.source / 'extension/manifest.json').write_text(json.dumps({'version': version}))

    def command(self, action, source=None):
        return subprocess.run([sys.executable, '-B', str((source or self.source) / 'manage.py'), action],
                              cwd=self.base, env=self.env, text=True, capture_output=True, timeout=15)

    def success(self, action):
        result = self.command(action)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        return result.stdout

    def health(self):
        conn = http.client.HTTPConnection(HOST, self.port, timeout=2)
        try:
            conn.request('GET', '/health')
            return json.loads(conn.getresponse().read())
        finally:
            conn.close()

    def test_service_from_long_user_path_restarts_without_affecting_source(self):
        self.success('check')
        self.assertNotEqual(self.command('status').returncode, 0)
        self.success('start')
        self.assertEqual(self.health(), {'ok': True, 'app': APP, 'version': '0.3.0'})
        self.assertIn('0.3.0', self.success('status'))
        self.success('check')
        self.success('start')
        self.assertFalse((self.source / 'var').exists())
        self.assertEqual((self.data / 'run').stat().st_mode & 0o077, 0)
        self.success('restart')
        self.success('stop')
        self.success('stop')
        with self.assertRaises(OSError):
            self.health()

    def test_replacing_source_allows_explicit_restart_of_previous_version(self):
        self.success('start')
        self.release('0.4.0')
        for action in ('start', 'status', 'check'):
            result = self.command(action)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('restart', result.stderr)
        self.assertEqual(self.health()['version'], '0.3.0')
        self.success('restart')
        self.assertEqual(self.health()['version'], '0.4.0')

    def test_other_install_cannot_take_over_a_managed_service(self):
        other = self.base / 'other'
        shutil.copytree(self.source, other)
        self.success('start')
        for action in ('check', 'start', 'status', 'stop', 'restart'):
            self.assertNotEqual(self.command(action, other).returncode, 0)
            self.assertEqual(self.health()['version'], '0.3.0')

    def test_unmanaged_listener_and_stale_pid_are_untouched(self):
        self.data.mkdir(mode=0o700, parents=True)
        (self.data / 'service.pid').write_text(str(os.getpid()))
        with socket.socket() as sock:
            sock.bind((HOST, self.port))
            sock.listen()
            for action in ('check', 'start', 'status', 'restart'):
                result = self.command(action)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(str(self.port), result.stderr)
            self.command('stop')
            with socket.create_connection((HOST, self.port), timeout=1):
                pass
        self.success('start')
        self.assertEqual(self.health()['app'], APP)

    def test_shared_or_redirected_control_directory_is_rejected(self):
        self.data.mkdir(mode=0o700, parents=True)
        destination = self.base / 'unrelated'
        destination.mkdir(mode=0o700)
        (self.data / 'run').symlink_to(destination)
        self.assertNotEqual(self.command('start').returncode, 0)
        self.assertEqual(list(destination.iterdir()), [])

    def test_start_handles_stale_socket_after_an_abrupt_exit(self):
        self.success('check')
        subprocess.run([sys.executable, '-I', '-B', '-c',
                        "import socket; socket.socket(socket.AF_UNIX).bind('control.sock')"],
                       check=True, cwd=self.data / 'run', env=self.env, timeout=3)
        self.success('start')
        self.assertEqual(self.health()['app'], APP)

    def test_missing_socket_with_live_lock_never_reports_stopped(self):
        import fcntl
        self.success('check')
        with (self.data / 'run/service.lock').open('a') as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            for action in ('stop', 'check', 'restart', 'start'):
                result = self.command(action)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('控制通道', result.stderr)

    def test_actual_service_health_and_web_from_isolated_source(self):
        for path in (ROOT / 'service').glob('*.py'):
            if path.name != 'runtime.py' and not path.name.startswith('test'):
                shutil.copyfile(path, self.source / 'service' / path.name)
        shutil.copyfile(ROOT / 'service/backlink_channels.json', self.source / 'service/backlink_channels.json')
        shutil.copyfile(ROOT / 'data/public_suffix_list.dat', self.source / 'data/public_suffix_list.dat')
        shutil.copyfile(ROOT / 'service/web/words.html', self.source / 'service/web/words.html')
        self.success('check')
        self.success('start')
        self.assertEqual(self.health()['app'], APP)
        codes = self.success('pair')
        extension, web = [s.split()[-1] for s in codes.strip().splitlines()]
        self.assertNotEqual(extension, web)
        for scope, key in [('extensionId', extension), ('webId', web)]:
            self.assertEqual(self.health()[scope], hashlib.sha256(key.encode()).hexdigest())
        self.assertEqual((self.data/'run'/'pair.json').stat().st_mode & 0o777, 0o600)
        self.success('restart')
        self.assertEqual(self.success('pair'), codes)
        def post(path, key, web_request):
            conn = http.client.HTTPConnection(HOST, self.port, timeout=2)
            headers = {'Content-Type': 'application/json'}
            if key:
                headers['X-Radar-Key'] = key
            if web_request:
                headers.update({'Origin':f'http://{HOST}:{self.port}', 'X-Page-Helper-Web': '1'})
            else:
                headers['X-Page-Helper']='1'
            try:
                conn.request('POST',path,'{}',headers)
                response=conn.getresponse()
                response.read()
                return response.status
            finally:
                conn.close()
        for path, web_request in [('/webcafe/state', False), ('/settings/api/state', False),
                                  ('/app/api/words/list', True)]:
            self.assertEqual(post(path, '', web_request), 401)
            self.assertEqual(post(path, 'foreign-user-code', web_request), 401)
            self.assertEqual(post(path, extension if web_request else web, web_request), 401)
            self.assertEqual(post(path, web if web_request else extension, web_request), 200)
        conn = http.client.HTTPConnection(HOST, self.port, timeout=2)
        try:
            conn.request('GET', '/app/words')
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), (ROOT / 'service/web/words.html').read_bytes())
        finally:
            conn.close()
        self.success('stop')

    def test_broken_new_release_cannot_interrupt_healthy_service(self):
        self.success('start')
        (self.source / 'extension/manifest.json').write_text('{"version":"0.1.0"}')
        self.assertNotEqual(self.command('restart').returncode, 0)
        self.assertNotEqual(self.command('check').returncode, 0)
        self.assertEqual(self.health()['version'], '0.3.0')
        self.success('stop')

    def test_rejected_health_does_not_leave_a_child_running(self):
        path = self.source / 'service/server.py'
        original = path.read_text()
        path.write_text(original.replace(APP, 'wrong-app'))
        self.assertNotEqual(self.command('start').returncode, 0)
        path.write_text(original)
        self.success('start')
        self.assertEqual(self.health()['app'], APP)

    def test_concurrent_starts_share_one_managed_service(self):
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            results = list(pool.map(self.command, ['start', 'start']))
        for result in results:
            self.assertEqual(result.returncode, 0, result.stderr)
        self.success('stop')
        with self.assertRaises(OSError):
            self.health()
