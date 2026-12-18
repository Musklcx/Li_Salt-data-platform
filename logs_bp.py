# -*- coding: utf-8 -*-
"""
运行日志与监控蓝图
------------------
- 页面：/logs（仅管理员，日志与健康查看）
- 接口：/api/logs/access（请求日志）、/api/logs/error（错误日志）、/api/health（健康检查）
数据来源：logger.py（logs/app.log、logs/error.log、内存统计）
"""
import os
import time
import sqlite3
from datetime import datetime
from flask import Blueprint, request, render_template
from resp import ok, fail
from logger import APP_LOG, ERROR_LOG, NAS_LOG, BACKUP_LOG, MAINTENANCE_LOG, get_stats, read_log_file

logs_bp = Blueprint('logs', __name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = os.path.join(BASE_DIR, 'logs')
DB_PATHS = {
    'users.db': os.path.join(BASE_DIR, 'data', 'users.db'),
    'db_day.db': os.path.join(BASE_DIR, 'data', 'db_day.db'),
    'db_balance.db': os.path.join(BASE_DIR, 'data', 'db_balance.db'),
    'attendance.db': os.path.join(BASE_DIR, 'data', 'attendance.db'),
}
BACKUP_ROOT = r'D:\MyWork\Flask\Backup\workweb'

# ---- 日志清理配置 ----
# 各面板「清空」按钮对应的活动日志与轮转前缀（白名单，避免误删其它文件）
LOG_TARGETS = {
    'access':      {'active': 'app.log',           'prefix': 'app.log.'},
    'error':       {'active': 'error.log',         'prefix': 'error.log.'},
    'nas':         {'active': 'nas_sync.log',      'prefix': 'nas_sync.log.'},
    'backup':      {'active': 'backup.log',        'prefix': 'backup.log.'},
    'maintenance': {'active': 'maintenance.log',   'prefix': 'maintenance.log.'},
}
# 过期清理时保护的活动日志（一律不删）
ACTIVE_LOGS = {
    'app.log', 'error.log', 'nas_sync.log', 'backup.log',
    'check.log', 'service.log', 'service.err.log', 'maintenance.log',
}
# 可清理的轮转文件前缀
ROTATED_PREFIXES = (
    'app.log.', 'error.log.', 'nas_sync.log.', 'backup.log.',
    'check.log.', 'service.log.', 'service.err.log.', 'maintenance.log.',
)
LEGACY_LOGS = {'dingtalk.log', 'wechat.log'}


def _write_maintenance(msg):
    """把手动清理动作追加到维护日志，便于追溯。"""
    try:
        with open(MAINTENANCE_LOG, 'a', encoding='utf-8') as f:
            f.write('%s [手动清理] %s\n' % (
                datetime.now().strftime('%Y-%m-%d %H:%M:%S'), msg))
    except Exception:
        pass


def _cleanup_expired(keep_days):
    """删除超过保留天数的轮转/遗留日志，返回被删文件名列表。"""
    cutoff = time.time() - keep_days * 86400
    removed = []
    if not os.path.isdir(LOG_DIR):
        return removed
    for name in os.listdir(LOG_DIR):
        path = os.path.join(LOG_DIR, name)
        if not os.path.isfile(path) or name in ACTIVE_LOGS:
            continue
        if not (name.startswith(ROTATED_PREFIXES) or name in LEGACY_LOGS):
            continue
        try:
            if os.path.getmtime(path) >= cutoff:
                continue
            os.remove(path)
            removed.append(name)
        except OSError:
            continue
    return sorted(removed)


def _clear_target(key):
    """清空指定日志：截断活动文件 + 删除其轮转文件。返回统计，未知 key 返回 None。"""
    cfg = LOG_TARGETS.get(key)
    if not cfg:
        return None
    active = cfg['active']
    prefix = cfg['prefix']
    truncated = False
    active_path = os.path.join(LOG_DIR, active)
    try:
        # 只截断内容，不删除文件本体（logger 持有文件句柄，删文件会导致后续写入失效）
        with open(active_path, 'w', encoding='utf-8'):
            pass
        truncated = True
    except OSError:
        pass
    removed = []
    if os.path.isdir(LOG_DIR):
        for name in os.listdir(LOG_DIR):
            if not name.startswith(prefix):
                continue
            path = os.path.join(LOG_DIR, name)
            if not os.path.isfile(path):
                continue
            try:
                os.remove(path)
                removed.append(name)
            except OSError:
                continue
    return {'active': active, 'truncated': truncated,
            'removed_rotated': sorted(removed)}


@logs_bp.route('/logs')
def page_logs():
    return render_template('logs.html')


@logs_bp.route('/api/logs/access')
def api_logs_access():
    """请求日志：默认返回今天的 app.log 末尾 limit 行（默认 200，最多 500）"""
    limit = min(int(request.args.get('limit', 200)), 500)
    lines = read_log_file(APP_LOG, limit)
    return ok({'lines': lines, 'file': os.path.basename(APP_LOG)})


@logs_bp.route('/api/logs/error')
def api_logs_error():
    limit = min(int(request.args.get('limit', 100)), 500)
    lines = read_log_file(ERROR_LOG, limit)
    return ok({'lines': lines, 'file': os.path.basename(ERROR_LOG)})


@logs_bp.route('/api/logs/nas')
def api_logs_nas():
    """NAS 化验数据每日更新日志。"""
    limit = min(int(request.args.get('limit', 100)), 500)
    lines = read_log_file(NAS_LOG, limit)
    return ok({'lines': lines, 'file': os.path.basename(NAS_LOG)})


@logs_bp.route('/api/logs/backup')
def api_logs_backup():
    """数据库备份日志。"""
    limit = min(int(request.args.get('limit', 100)), 500)
    lines = read_log_file(BACKUP_LOG, limit)
    return ok({'lines': lines, 'file': os.path.basename(BACKUP_LOG)})


@logs_bp.route('/api/logs/maintenance')
def api_logs_maintenance():
    """日志清理维护记录。"""
    limit = min(int(request.args.get('limit', 100)), 500)
    lines = read_log_file(MAINTENANCE_LOG, limit)
    return ok({'lines': lines, 'file': os.path.basename(MAINTENANCE_LOG)})


@logs_bp.route('/api/logs/cleanup', methods=['POST'])
def api_logs_cleanup():
    """手动清理过期日志：删除超过 keep_days 天的轮转/遗留日志（活动日志不动）。"""
    body = request.get_json(silent=True) or {}
    try:
        keep_days = int(body.get('keep_days', 30))
    except (TypeError, ValueError):
        keep_days = 30
    keep_days = max(1, min(keep_days, 365))
    removed = _cleanup_expired(keep_days)
    _write_maintenance('过期日志清理：保留 %d 天，删除 %d 个文件%s' % (
        keep_days, len(removed), ('（' + ', '.join(removed) + '）') if removed else ''))
    return ok({'keep_days': keep_days, 'removed': removed, 'count': len(removed)})


@logs_bp.route('/api/logs/clear', methods=['POST'])
def api_logs_clear():
    """手动清空指定日志：截断当前文件 + 删除其轮转文件。"""
    body = request.get_json(silent=True) or {}
    key = body.get('key', '')
    result = _clear_target(key)
    if result is None:
        return fail('未知的日志类型：%s' % key, http=400)
    _write_maintenance('清空日志：%s，截断活动文件=%s，删除轮转 %d 个' % (
        result['active'], '是' if result['truncated'] else '否',
        len(result['removed_rotated'])))
    return ok(result)


@logs_bp.route('/api/health')
def api_health():
    """健康检查：服务状态 / 运行时长 / 今日请求与错误 / 四个库连通性 / 最近备份"""
    stats = get_stats()

    # 四个数据库连通性（含考勤库 attendance.db）
    db_status = {}
    for name, path in DB_PATHS.items():
        ok_flag = False
        try:
            conn = sqlite3.connect(path)
            conn.execute('SELECT 1').fetchone()
            conn.close()
            ok_flag = True
        except Exception as e:
            ok_flag = False
        db_status[name] = ok_flag

    # 最近备份：Backup 目录下最新一天的文件数
    backup = {'available': False, 'latest': None, 'file_count': 0}
    if os.path.isdir(BACKUP_ROOT):
        try:
            days = sorted(d for d in os.listdir(BACKUP_ROOT)
                          if os.path.isdir(os.path.join(BACKUP_ROOT, d)))
            if days:
                latest = days[-1]
                files = [f for f in os.listdir(os.path.join(BACKUP_ROOT, latest))
                         if f.endswith('.db')]
                backup = {'available': True, 'latest': latest,
                          'file_count': len(files)}
        except Exception:
            pass

    return ok({
        'status': 'running',
        'start_time': stats['start_time'],
        'uptime_seconds': stats['uptime_seconds'],
        'date': stats['date'],
        'requests_today': stats['requests_today'],
        'errors_today': stats['errors_today'],
        'db_status': db_status,
        'backup': backup,
    })
