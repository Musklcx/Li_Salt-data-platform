# -*- coding: utf-8 -*-
"""
NAS 化验数据每日增量更新
========================
每天由 Windows 任务计划调用：
  扫描 NAS 最新年份的碳酸锂报告单 -> 下载变化文件 -> 严格校验 -> 事务入库 -> 写日志

默认处理「上个月 + 本月」。没有文件、文件未变化、报告单暂时没有明细，均按正常情况跳过。
不做数据库备份；不删除源文件中已消失的历史批次。

用法：
    python tools/sync_assay_daily.py
    python tools/sync_assay_daily.py --months 10 11 12
    python tools/sync_assay_daily.py --force
"""
import argparse
import datetime as dt
import json
import os
import sys
import tempfile
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
TOOLS_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from logger import log_nas_sync
from fetch_assay_nas import load_cfg, connect, report_dir, list_reports
from import_assay import read_sheet, save_detailed

CACHE_DIR = BASE_DIR / "data" / "nas_assay_cache"
STATE_FILE = CACHE_DIR / "sync_state.json"
LOCK_FILE = CACHE_DIR / "sync.lock"
DEFAULT_CONFIG = r"D:\MyPcWk\pythonProject2\config.json"


def load_state():
    if not STATE_FILE.exists():
        return {"version": 1, "files": {}}
    try:
        with STATE_FILE.open("r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict) or not isinstance(data.get("files"), dict):
            raise ValueError("state 文件格式不正确")
        return data
    except Exception as exc:
        raise RuntimeError("读取同步状态失败：%s" % exc)


def save_state(state):
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="sync_state_", suffix=".tmp", dir=str(CACHE_DIR))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, STATE_FILE)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def same_file(state, folder, name, size, mtime):
    old = state.get("files", {}).get(folder + "/" + name)
    if not old:
        return False
    try:
        return int(old.get("size", -1)) == int(size) and int(old.get("mtime", -1)) == int(mtime)
    except (TypeError, ValueError):
        return False


def mark_state(state, folder, name, size, mtime, local_name, rows):
    state.setdefault("files", {})[folder + "/" + name] = {
        "size": int(size), "mtime": int(mtime), "local": local_name,
        "rows": int(rows), "synced_at": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }


def validate_rows(rows, info, filename):
    """返回致命错误列表；空报告单返回空列表，由上层按“暂无数据”处理。"""
    errors = []
    if info.get("skipped_partial"):
        errors.append("存在 %d 行日期/批次不完整" % info["skipped_partial"])
    # 数值列遇到任何非数字内容已统一按暂无数据处理（见 read_num），仅提示、不阻断

    seen = {}
    for index, row in enumerate(rows, 1):
        batch = str(row.get("批次") or "").strip()
        try:
            dt.datetime.strptime(row.get("日期") or "", "%Y/%m/%d")
        except ValueError:
            errors.append("第%d条日期无效：%s" % (index, row.get("日期")))
        if not batch:
            errors.append("第%d条批次为空" % index)
        # 非数字内容已按暂无数据处理，不当作缺值阻断
        nn_fields = set(row.get("_non_numeric_fields") or ())
        for field in ("碳酸锂含量", "水分"):
            if row.get(field) is None and field not in nn_fields:
                errors.append("批次 %s 的%s为空" % (batch or index, field))
        for field in ("碳酸锂含量", "水分"):
            value = row.get(field)
            if value is not None and not (0 <= float(value) <= 100):
                errors.append("批次 %s 的%s超出0~100：%s" % (batch, field, value))
        for field in ("氟含量", "磁性物质"):
            value = row.get(field)
            if value is not None and float(value) < 0:
                errors.append("批次 %s 的%s不能为负数：%s" % (batch, field, value))
        signature = tuple(row.get(k) for k in (
            "日期", "批次", "碳酸锂含量", "水分", "氟含量", "磁性物质", "结果判定"
        ))
        if batch in seen and seen[batch] != signature:
            errors.append("批次 %s 内容冲突" % batch)
        seen[batch] = signature
    return errors


def default_periods(today=None):
    """返回 (年份, 月份) 列表；1 月自动跨年检查上一年 12 月和当年 1 月。"""
    today = today or dt.date.today()
    first_this_month = today.replace(day=1)
    last_month = first_this_month - dt.timedelta(days=1)
    return [(last_month.year, last_month.month), (today.year, today.month)]


def default_months():
    """兼容旧调用：只返回月份数字，年份由 default_periods 处理。"""
    return sorted({month for _, month in default_periods()})


def download_changed(conn, share, folder, year, hit, state, force=False):
    month, name, size, mtime = hit
    if not force and same_file(state, folder, name, size, mtime):
        return None
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    local = CACHE_DIR / ("%s%s" % (year, name))
    fd, tmp_name = tempfile.mkstemp(prefix="nas_download_", suffix=".xlsx", dir=str(CACHE_DIR))
    os.close(fd)
    try:
        with open(tmp_name, "wb") as f:
            conn.retrieveFile(share, folder + "/" + name, f)
        actual = os.path.getsize(tmp_name)
        if int(size) > 0 and actual != int(size):
            raise RuntimeError("%s 下载不完整：NAS %d 字节，本地 %d 字节" % (name, size, actual))
        os.replace(tmp_name, local)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
    return {
        "month": month, "name": name, "size": int(size), "mtime": int(mtime),
        "local": str(local), "local_name": local.name,
    }


def run(args):
    started = dt.datetime.now()
    log_nas_sync("开始更新：期间=%s%s" % (
        ",".join("%d年%d月" % p for p in args.periods), "，强制模式" if args.force else ""
    ))
    cfg = load_cfg(args.config)
    state = load_state()
    conn = connect(cfg)
    changed = []
    try:
        share = cfg.get("share", "工艺研发中心")
        for year, month in args.periods:
            folder, year_name = report_dir(conn, share, cfg, year)
            try:
                items = list_reports(conn, share, folder)
            except Exception as exc:
                # 新一年的目录尚未建立属于正常情况；NAS 连接异常仍由外层捕获并报错。
                if any(code in str(exc) for code in (
                    "NT_STATUS_NO_SUCH_FILE", "NT_STATUS_OBJECT_PATH_NOT_FOUND", "C000003A"
                )):
                    log_nas_sync("无数据：NAS 目录 %s/%s 尚未建立，正常跳过" % (share, folder))
                    continue
                raise
            selected = [x for x in items if x[0] == month]
            if not selected:
                log_nas_sync("无数据：NAS 目录 %s/%s 中未找到 %d 月报告单，正常跳过" % (
                    share, folder, month
                ))
                continue
            for hit in selected:
                downloaded = download_changed(conn, share, folder, year_name, hit, state, args.force)
                if downloaded:
                    changed.append(downloaded)
                    log_nas_sync("已下载：%s（%.1f KB）" % (hit[1], hit[2] / 1024.0))
                else:
                    log_nas_sync("未变化，跳过：%s" % hit[1])
    finally:
        conn.close()

    if not changed:
        log_nas_sync("无数据：所有目标报告单均未变化，正常跳过")
        return 0

    all_rows = []
    summaries = []
    for item in changed:
        try:
            rows, info = read_sheet(item["local"])
        except SystemExit as exc:
            raise RuntimeError("%s：%s" % (item["name"], exc))
        except Exception as exc:
            raise RuntimeError("%s 解析失败：%s" % (item["name"], exc))
        errors = validate_rows(rows, info, item["name"])
        if errors:
            raise RuntimeError("%s 校验失败：%s" % (item["name"], "；".join(errors[:10])))
        nn = info.get("non_numeric") or []
        if nn:
            log_nas_sync("提示：%s 有 %d 处非数字内容（按暂无数据处理）：%s" % (
                item["name"], len(nn), "；".join(
                    "第%s行%s=%s" % (x["row"], x["field"], x["value"]) for x in nn[:5]
                )
            ))
        item["rows"] = len(rows)
        summaries.append("%s=%d批" % (item["name"], len(rows)))
        all_rows.extend(rows)

    if not all_rows:
        for item in changed:
            mark_state(state, folder, item["name"], item["size"], item["mtime"],
                       item["local_name"], item["rows"])
        save_state(state)
        log_nas_sync("无数据：报告单可正常打开但暂无有效明细（%s），已记录文件状态，正常跳过" %
                     "，".join(summaries))
        return 0

    stats = save_detailed(all_rows)
    for item in changed:
        mark_state(state, folder, item["name"], item["size"], item["mtime"],
                   item["local_name"], item["rows"])
    save_state(state)

    elapsed = (dt.datetime.now() - started).total_seconds()
    log_nas_sync(
        "更新完成：%s；新增%d批，更新%d批，未变化%d批，数据库%d→%d批，耗时%.1f秒" % (
            "，".join(summaries), stats["new"], stats["updated"], stats["unchanged"],
            stats["before"], stats["after"], elapsed
        )
    )
    if stats["new"] == 0 and stats["updated"] == 0:
        log_nas_sync("无数据：本次文件有变化，但没有新增或变更的批次，正常跳过")
    return 0


def main():
    parser = argparse.ArgumentParser(description="NAS 化验数据每日增量更新")
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    parser.add_argument("--months", nargs="*", type=int, default=None,
                        help="指定当前年份的月份；默认上个月和本月（自动跨年）")
    parser.add_argument("--force", action="store_true", help="忽略文件状态，强制重新下载校验")
    args = parser.parse_args()
    if args.months is None:
        args.periods = default_periods()
    else:
        invalid = [m for m in args.months if not 1 <= m <= 12]
        if invalid:
            parser.error("月份必须在 1~12 之间：%s" % ",".join(map(str, invalid)))
        args.periods = [(dt.date.today().year, m) for m in sorted(set(args.months))]

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    lock = None
    try:
        if os.name == "nt":
            import msvcrt
            lock = open(LOCK_FILE, "a+b")
            if lock.tell() == 0:
                lock.write(b"0")
                lock.flush()
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                log_nas_sync("已有更新任务正在运行，本次跳过", "WARNING")
                return 0
        return run(args)
    except Exception as exc:
        log_nas_sync("更新失败：%s" % exc, "ERROR")
        return 1
    finally:
        if lock is not None:
            try:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            except Exception:
                pass
            lock.close()


if __name__ == "__main__":
    raise SystemExit(main())
