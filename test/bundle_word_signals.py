"""把侧栏算法附到现有静态网页脚本，兼容已启动的旧服务。"""
from pathlib import Path

if __name__ == '__main__':
    root = Path(__file__).resolve().parents[1]
    scripts = ('word-signals.js', 'word-creative.js', 'word-volumes.js', 'word-focus.js', 'word-volume-import.js', 'word-focus-ui.js')
    source = ''.join((root / 'extension' / name).read_text(encoding='utf-8') for name in scripts)
    web = root / 'service/web/words.js'
    marker = '// END word-signals.js\n'
    body = web.read_text(encoding='utf-8').split(marker, 1)[-1]
    if not body.startswith("'use strict';"):
        raise ValueError('找词网页脚本开头不符合预期')
    web.write_text(source + marker + body, encoding='utf-8')
