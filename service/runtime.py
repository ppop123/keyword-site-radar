"""外发版按 macOS 用户保存数据，更新源码目录不改变存储位置。"""
from pathlib import Path

VERSION = '0.4.0'
PORT = 18793
DATA_DIR = Path.home() / 'Library' / 'Application Support' / 'KeywordSiteRadar'
