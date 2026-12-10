# -*- coding: utf-8 -*-
"""
从 NAS 下载《碳酸锂检测报告单》
----------------------------------------------------------------
直连 SMB（pysmb），走 config.json 里的账号，不用开 File Station。
下载到 data/nas_assay_cache/，随后交由 tools/import_assay.py 入库。

用法：
    python tools/fetch_assay_nas.py                # 默认取最近 3 个月
    python tools/fetch_assay_nas.py 10 11 12       # 取指定月份
    python tools/fetch_assay_nas.py --list         # 只列出目录里有哪些报告单
配置默认读 D:\\MyPcWk\\pythonProject2\\config.json，可用 --config 覆盖。
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE_DIR = os.path.join(BASE_DIR, "data", "nas_assay_cache")
DEFAULT_CONFIG = r"D:\MyPcWk\pythonProject2\config.json"


def load_cfg(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def connect(cfg):
    from smb.SMBConnection import SMBConnection
    conn = SMBConnection(cfg.get("username", ""), cfg.get("password", ""),
                         "workbuddy-client", cfg.get("nas_name") or "Nas_1",
                         use_ntlm_v2=True, is_direct_tcp=True)
    if not conn.connect(cfg["nas_ip"], int(cfg.get("nas_port", 445)), timeout=20):
        raise SystemExit("× 连接 NAS 失败")
    return conn


def report_dir(conn, share, cfg, year=None):
    """拼接 产品报告单/<年份>/碳酸锂；year 为空时取最新年份。"""
    root = cfg.get("root_dir", "产品报告单")
    pat = re.compile(cfg.get("year_dir_pattern", r"^\d{4}年产品报告单$"))
    years = sorted([it.filename for it in conn.listPath(share, root)
                    if it.isDirectory and pat.match(it.filename)], reverse=True)
    if not years:
        raise SystemExit("× %s 下没有年份目录" % root)
    selected = "%d年产品报告单" % int(year) if year is not None else years[0]
    return "/".join([root, selected, cfg.get("target_folder", "碳酸锂")]), selected


def list_reports(conn, share, folder):
    pat = re.compile(r"^碳酸锂检测报告单\s*(\d{1,2})月.*\.xlsx$")
    out = []
    for it in conn.listPath(share, folder):
        if it.isDirectory or it.filename.startswith("~$"):
            continue
        m = pat.match(it.filename)
        if m:
            out.append((int(m.group(1)), it.filename, it.file_size, it.last_write_time))
    return sorted(out)


def main():
    ap = argparse.ArgumentParser(description="从 NAS 下载化验报告单")
    ap.add_argument("months", nargs="*", type=int, help="月份，如 10 11 12；默认最近 3 个月")
    ap.add_argument("--config", default=DEFAULT_CONFIG)
    ap.add_argument("--list", action="store_true", help="只列出报告单")
    args = ap.parse_args()

    cfg = load_cfg(args.config)
    conn = connect(cfg)
    try:
        share = cfg.get("share", "工艺研发中心")
        folder, year = report_dir(conn, share, cfg)
        items = list_reports(conn, share, folder)
        print("目录：%s/%s（%d 份报告单）" % (share, folder, len(items)))
        if args.list:
            for m, name, size, ts in items:
                print("  %-4d %-40s %8.1f KB  %s" % (m, name, size / 1024,
                      datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")))
            return

        months = args.months or sorted({m for m, *_ in items}, reverse=True)[:3]
        os.makedirs(CACHE_DIR, exist_ok=True)
        for m in months:
            hit = next((x for x in items if x[0] == m), None)
            if not hit:
                print("! %d 月：NAS 上没有找到报告单" % m)
                continue
            name = hit[1]
            local = os.path.join(CACHE_DIR, "%s%s" % (year, name))
            with open(local, "wb") as f:
                conn.retrieveFile(share, "/".join([folder, name]), f)
            print("√ %d 月 → %s（%.1f KB）" % (m, local, os.path.getsize(local) / 1024))
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
