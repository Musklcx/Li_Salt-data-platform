# -*- coding: utf-8 -*-
"""项目日志维护：清理超过保留期限的轮转日志，并记录维护结果。"""
import os
import time
import logging
from logging.handlers import TimedRotatingFileHandler

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOG_DIR = os.path.join(BASE_DIR, "logs")
KEEP_DAYS = 30

# 当前活动日志不删除；仅清理轮转文件及已停用的旧通道日志。
ACTIVE_LOGS = {
    "app.log", "error.log", "nas_sync.log", "backup.log",
    "check.log", "service.log", "service.err.log", "maintenance.log",
}
ROTATED_PREFIXES = (
    "app.log.", "error.log.", "nas_sync.log.", "backup.log.",
    "check.log.", "service.log.", "service.err.log.",
)
LEGACY_LOGS = {"dingtalk.log", "wechat.log"}

os.makedirs(LOG_DIR, exist_ok=True)
logger = logging.getLogger("workweb.log_maintenance")
logger.setLevel(logging.INFO)
logger.propagate = False
if not logger.handlers:
    handler = TimedRotatingFileHandler(
        os.path.join(LOG_DIR, "maintenance.log"),
        when="midnight", backupCount=30, encoding="utf-8",
    )
    handler.setFormatter(logging.Formatter(
        "%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    ))
    logger.addHandler(handler)


def cleanup_old_logs(keep_days=KEEP_DAYS):
    cutoff = time.time() - keep_days * 86400
    removed = []
    kept = 0
    for name in os.listdir(LOG_DIR):
        path = os.path.join(LOG_DIR, name)
        if not os.path.isfile(path) or name in ACTIVE_LOGS:
            continue
        is_rotated = name.startswith(ROTATED_PREFIXES)
        is_legacy = name in LEGACY_LOGS
        if not (is_rotated or is_legacy):
            continue
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        if mtime >= cutoff:
            kept += 1
            continue
        try:
            os.remove(path)
            removed.append(name)
        except OSError as exc:
            logger.warning("删除失败 %s: %s", name, exc)
    logger.info("日志维护完成：保留=%s天，删除=%s个，保留较新轮转日志=%s个",
                keep_days, len(removed), kept)
    if removed:
        logger.info("已删除: %s", ", ".join(sorted(removed)))
    return removed


if __name__ == "__main__":
    cleanup_old_logs()
