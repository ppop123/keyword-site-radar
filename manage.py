#!/usr/bin/env python3
"""macOS 本机服务管理。控制通道只对当前用户开放，完全不依赖 PID。"""
import argparse
import http.client
import hashlib
import secrets
import re
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import threading


ROOT = Path(__file__).resolve().parent
HOST = '127.0.0.1'
APP = 'keyword-site-radar'
CONTROL = 'control.sock'
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / 'service'))


def prepare():
    if sys.platform != 'darwin' or sys.version_info < (3, 13):
        raise RuntimeError('需要 macOS 和 Python 3.13 或更新版本。')
    import runtime
    os.umask(0o077)
    for path in (runtime.DATA_DIR, runtime.DATA_DIR / 'run'):
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError('数据目录须归当前用户独占，不能使用符号链接或共享目录。')
    # 使用相对套接字名，避开 macOS 对 Unix socket 路径长度的限制。
    os.chdir(runtime.DATA_DIR / 'run')
    return runtime


def prerequisites(runtime):
    for name in ('extension/panel.html', 'extension/panel.js', 'extension/word-signals.js', 'data/public_suffix_list.dat',
                 'service/web/index.html', 'service/web/words.html'):
        if not (ROOT / name).is_file():
            raise RuntimeError(f'源码不完整，缺少 {name}。')
    manifest = json.loads((ROOT / 'extension/manifest.json').read_text(encoding='utf-8'))
    if not isinstance(manifest, dict) or manifest.get('version') != runtime.VERSION:
        raise RuntimeError('扩展和服务的版本不一致，请使用同一发行版本的文件。')
    import server
    server._load_psl()
    return server.Handler


def health(runtime):
    conn = http.client.HTTPConnection(HOST, runtime.PORT, timeout=3)
    try:
        conn.request('GET', '/health')
        response = conn.getresponse()
        info = json.loads(response.read(4096))
        if (response.status != 200 or not isinstance(info, dict) or info.get('ok') is not True
                or info.get('app') != APP or info.get('version') != runtime.VERSION):
            raise RuntimeError('服务健康检查未通过，请运行 python3 manage.py restart。')
    finally:
        conn.close()


class LocalServer(ThreadingHTTPServer):
    # 关闭前等正在处理的写入结束。空闲连接不会无限阻塞停止操作。
    daemon_threads = False

    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(15)
        return connection, address


def wait_for_stop(control, runtime):
    identity = json.dumps([APP, str(ROOT), runtime.PORT, runtime.VERSION]).encode() + b'\n'
    while True:
        client, _ = control.accept()
        client.settimeout(3)
        try:
            client.sendall(identity)
            if client.recv(1) == b'S':
                return client
        except OSError:
            client.close()
            continue
        client.close()


def pairing_keys(*, create=False):
    path = Path('pair.json')
    if create and not path.exists():
        with path.open('x', encoding='utf-8') as f:
            json.dump({role: secrets.token_hex(16) for role in ('extension', 'web')}, f)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('配对文件必须由当前用户独占。')
    keys = json.loads(path.read_text(encoding='utf-8'))
    if (not isinstance(keys, dict) or set(keys) != {'extension', 'web'}
            or any(not isinstance(k, str) or not re.fullmatch('[0-9a-f]{32}', k) for k in keys.values())
            or keys['extension'] == keys['web']):
        raise RuntimeError('本机配对文件损坏，请从自己的备份恢复。')
    return keys


def paired_handler(handler, keys):
    # 管理页与扩展使用独立授权，网页的配对码不能读写扩展的 API 配置。
    class PairedHandler(handler):
        pairing_ids = {role + 'Id': hashlib.sha256(key.encode()).hexdigest() for role, key in keys.items()}

        def do_POST(self):
            role = 'web' if self.path.startswith('/app/') else 'extension'
            supplied = self.headers.get_all('X-Radar-Key', [])
            if (len(supplied) != 1 or not supplied[0].isascii()
                    or not secrets.compare_digest(supplied[0], keys[role])):
                self.close_connection = True
                return self._send(401, {'error': '请先用当前系统账号的配对码连接服务。'})
            return super().do_POST()

    return PairedHandler


def run_service(runtime, ready):
    import fcntl
    with open('service.lock', 'a') as lease:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        handler = paired_handler(prerequisites(runtime), pairing_keys(create=True))
        with LocalServer((HOST, runtime.PORT), handler) as http, socket.socket(socket.AF_UNIX) as control:
            path = Path(CONTROL)
            if not path.is_symlink() and path.is_socket():
                path.unlink()  # 获得独占锁后才清理上次异常退出留下的套接字
            control.bind(CONTROL)
            try:
                control.listen()
                thread = threading.Thread(target=http.serve_forever, args=(0.1,), daemon=True)
                thread.start()
                try:
                    health(runtime)
                    ready.sendall(b'OK')
                    if ready.recv(1) != b'+':
                        return
                    ready.close()
                    client = wait_for_stop(control, runtime)
                finally:
                    http.shutdown()
            finally:
                path.unlink(missing_ok=True)
    # 回复时 HTTP 已停止、写入已完成且独占锁已经释放，此时 restart 才能安全启动。
    with client:
        client.sendall(b'OK')


def start(runtime):
    parent, child = socket.socketpair()
    with parent, child:
        parent.settimeout(10)
        proc = subprocess.Popen(
            [sys.executable, '-I', '-B', str(ROOT / 'manage.py'), '_serve', str(child.fileno())],
            start_new_session=True, pass_fds=(child.fileno(),), stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        child.close()
        if parent.recv(2, socket.MSG_WAITALL) != b'OK':
            proc.wait(timeout=5)
            raise RuntimeError(f'启动失败，请检查端口 {runtime.PORT} 和本机服务版本。')
        parent.sendall(b'+')


def manage(action, runtime):
    import fcntl
    if action in ('start', 'restart', 'check'):
        prerequisites(runtime)
    with socket.socket(socket.AF_UNIX) as control:
        control.settimeout(10)
        try:
            if Path(CONTROL).is_symlink():
                raise RuntimeError('控制通道不能使用符号链接。')
            control.connect(CONTROL)
        except (FileNotFoundError, ConnectionRefusedError):
            with open('service.lock', 'a') as lease:
                try:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise RuntimeError('服务正忙或控制通道不可用，请稍后再试。') from None
            if action == 'stop':
                print('服务已停止。')
                return
            try:
                with socket.socket() as probe:
                    probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    probe.bind((HOST, runtime.PORT))
                    probe.listen()
            except OSError:
                raise RuntimeError(f'端口 {runtime.PORT} 已被占用，无法确认服务归属，请先检查占用程序。') from None
            if action in ('status', 'pair'):
                raise RuntimeError('服务未启动。请运行 python3 manage.py start。')
            if action == 'check':
                print(f'环境检查通过，端口 {runtime.PORT} 可用。')
                return
        else:
            with control.makefile('rb') as stream:
                identity = json.loads(stream.readline(8192))
                if (not isinstance(identity, list) or len(identity) != 4
                        or identity[:3] != [APP, str(ROOT), runtime.PORT]):
                    raise RuntimeError('已有另一份源码启动的服务，请先从原目录停止它。')
                if action in ('stop', 'restart'):
                    control.sendall(b'S')
                    if stream.read(2) != b'OK':
                        raise RuntimeError('尚未确认服务停止，请用 status 查看状态。')
                    if action == 'stop':
                        print('服务已停止。')
                        return
                else:
                    if identity[3] != runtime.VERSION:
                        raise RuntimeError('服务运行的是其他版本，请运行 python3 manage.py restart。')
                    health(runtime)
                    if action == 'pair':
                        keys = pairing_keys()
                        print('插件配对码', keys['extension'])
                        print('网页配对码', keys['web'])
                        return
                    print(f'服务 {runtime.VERSION} 运行正常，http://{HOST}:{runtime.PORT}/app/')
                    return
    start(runtime)
    print(f'服务 {runtime.VERSION} 已启动，http://{HOST}:{runtime.PORT}/app/')


def main():
    runtime = prepare()
    if len(sys.argv) == 3 and sys.argv[1] == '_serve':
        with socket.socket(fileno=int(sys.argv[2])) as ready:
            ready.settimeout(10)
            run_service(runtime, ready)
        return
    parser = argparse.ArgumentParser(description='管理新词新站点点通本机服务')
    parser.add_argument('action', choices=('start', 'stop', 'status', 'restart', 'check', 'pair'))
    args = parser.parse_args()
    import fcntl
    with open('command.lock', 'a') as command:
        fcntl.flock(command, fcntl.LOCK_EX)
        manage(args.action, runtime)


if __name__ == '__main__':
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, ImportError, SyntaxError, ValueError, http.client.HTTPException,
            subprocess.SubprocessError) as error:
        sys.exit(f'服务管理失败（{type(error).__name__}），请检查源码、数据目录权限和服务状态。')
