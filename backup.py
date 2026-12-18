# -*- coding: utf-8 -*-
"""
每日自动备份脚本
----------------
- 备份对象：data/ 下 4 个 SQLite 库（users.db / db_day.db / db_balance.db / attendance.db）
- 备份位置：D:\\MyWork\\Flask\\Backup\\workweb\\<日期>\\  （外部目录，不随项目打包、不被 git 追踪）
- 保留策略：只保留最近 30 天的备份，更早的自动清理
- 使用：手动运行  .venv\\Scripts\\python.exe backup.py
        或由 Windows 计划任务每日自动执行（任务名 Workweb每日备份，03:00）
"""
import os
import shutil
import sqlite3
import datetime
import logging
from logging.handlers import TimedRotatingFileHandler

BASE = os.path.dirname(os.path.abspath(__file__))
DB_DIR = os.path.join(BASE, 'data')
BACKUP_ROOT = r'D:\MyWork\Flask\Backup\workweb'   # ← 备份位置（可自行修改）
KEEP = 30                                          # ← 保留天数（可自行修改）

DBS = ['users.db', 'db_day.db', 'db_balance.db', 'attendance.db']

LOG_DIR = os.path.join(BASE, 'logs')
os.makedirs(LOG_DIR, exist_ok=True)
LOG_FILE = os.path.join(LOG_DIR, 'backup.log')
_logger = logging.getLogger('workweb.backup')
_logger.setLevel(logging.INFO)
_logger.propagate = False
if not _logger.handlers:
    _fh = TimedRotatingFileHandler(LOG_FILE, when='midnight', backupCount=30, encoding='utf-8')
    _fh.setFormatter(logging.Formatter('%(asctime)s [%(levelname)s] %(message)s',
                                       datefmt='%Y-%m-%d %H:%M:%S'))
    _logger.addHandler(_fh)
    _sh = logging.StreamHandler()
    _sh.setFormatter(_fh.formatter)
    _logger.addHandler(_sh)


def backup_database(src, dest):
    """使用 SQLite 在线备份 API，保证 WAL 模式下也能得到一致快照。"""
    tmp = dest + '.tmp'
    src_con = sqlite3.connect(f'file:{src}?mode=ro', uri=True)
    dst_con = sqlite3.connect(tmp)
    try:
        src_con.backup(dst_con)
        dst_con.commit()
    finally:
        dst_con.close()
        src_con.close()
    os.replace(tmp, dest)


def main():
    today = datetime.date.today().strftime('%Y-%m-%d')
    dest_dir = os.path.join(BACKUP_ROOT, today)
    os.makedirs(dest_dir, exist_ok=True)

    copied = []
    try:
        for name in DBS:
            src = os.path.join(DB_DIR, name)
            if not os.path.exists(src):
                _logger.warning('[跳过] 不存在: %s', src)
                continue
            backup_database(src, os.path.join(dest_dir, name))
            copied.append(name)
    except Exception:
        _logger.exception('[失败] 数据库备份异常')
        raise

    # 清理：只删除可识别为 YYYY-MM-DD 的旧备份目录，避免误删其它内容。
    if os.path.isdir(BACKUP_ROOT):
        dated_dirs = []
        for name in os.listdir(BACKUP_ROOT):
            path = os.path.join(BACKUP_ROOT, name)
            if not os.path.isdir(path):
                continue
            try:
                datetime.datetime.strptime(name, '%Y-%m-%d')
            except ValueError:
                continue
            dated_dirs.append(name)
        dated_dirs.sort()
        while len(dated_dirs) > KEEP:
            old = dated_dirs.pop(0)
            shutil.rmtree(os.path.join(BACKUP_ROOT, old), ignore_errors=True)
            _logger.info('[清理] 删除旧备份 %s', old)

    _logger.info('[完成] %s 备份: %s → %s', today,
                 ', '.join(copied) if copied else '无', dest_dir)


if __name__ == '__main__':
    main()
