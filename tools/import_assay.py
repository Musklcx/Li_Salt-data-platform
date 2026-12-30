# -*- coding: utf-8 -*-
"""
化验数据导入脚本（碳酸锂检测报告单 → db_day.db 的 Li_assay 表）
----------------------------------------------------------------
数据源：车间化验室每月出具的《碳酸锂检测报告单 X月.xlsx》
        工作表「碳酸锂」，表头在第 5 行，明细自第 6 行起。

列映射（按表头名自动识别，不按固定列号）：
    检测日期/日期   → 日期（统一 YYYY/MM/DD）
    批次           → 批次（唯一键，重复导入自动覆盖）
    Li2CO3        → 碳酸锂含量（%，原样）
    F             → 氟含量（ppm，原样）
    磁性物质       → 磁性物质（ppb，原样；"/" 记为空）
    水份/水分      → 水分（%，原样）
    结果判定（外观 + 化学指标两列）→ 结果判定（任一不合格即「不合格」）
    锂金属锂（计算列）→ 每批固定 2 吨：2*(1-水分/100)*(碳酸锂含量/100)*13.88/73.89（吨）

用法：
    python tools/import_assay.py "C:\\path\\碳酸锂检测报告单  12月.xlsx"
    python tools/import_assay.py 文件1.xlsx 文件2.xlsx --dry-run
    python tools/import_assay.py 文件.xlsx --sheet 碳酸锂
"""
import argparse
import datetime as dt
import os
import re
import sqlite3
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_FILE = os.path.join(BASE_DIR, "data", "db_day.db")

TABLE = "Li_assay"

# 表头关键词 → 目标列（按顺序匹配，先命中先用）
FIELD_RULES = [
    ("日期", ["检测日期", "日期"]),
    # 报告单的批次列表头是合并单元格，第 5 行上写作「测试项目」
    ("批次", ["批次", "测试项目"]),
    ("碳酸锂含量", ["Li2CO3", "碳酸锂含量"]),
    ("氟含量", ["F"]),
    ("磁性物质", ["磁性物质", "磁性"]),
    ("水分", ["水份", "水分"]),
]


def _clean(h):
    """表头归一：去空白/换行/星号，转大写便于匹配"""
    if h is None:
        return ""
    return re.sub(r"[\s\n\r\t*（）()：:]+", "", str(h)).strip().upper()


def _num(v):
    """单元格 → 数字；空、'/'、'-' 或任何非数字内容 → None（按暂无数据处理）"""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if s in ("", "/", "-", "—", "不适用"):
        return None
    try:
        return float(s)
    except ValueError:
        # 「待复测」及任意其它文字/异常格式统一视为该指标暂无数值，不阻断整份报告单
        return None


def _date(v):
    """单元格 → 'YYYY/MM/DD'；无法识别返回 None"""
    if v is None:
        return None
    if isinstance(v, (dt.datetime, dt.date)):
        return "%04d/%02d/%02d" % (v.year, v.month, v.day)
    s = str(v).strip()
    if not s:
        return None
    m = re.match(r"^(\d{4})[./\-年](\d{1,2})[./\-月](\d{1,2})", s)
    if not m:
        return None
    return "%04d/%02d/%02d" % (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _verdict(v):
    """判定单元格 → True/False/None（True=合格）"""
    if v is None:
        return None
    s = str(v).strip()
    if not s or s in ("/", "-"):
        return None
    if "不合格" in s:
        return False
    if "合格" in s:
        return True
    return None


def read_sheet(path, sheet=None):
    """读取一张报告单，返回 (rows, info)"""
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True)
    if sheet and sheet in wb.sheetnames:
        ws = wb[sheet]
    else:
        # 默认取第一张含「碳酸锂」的表，否则第一张
        ws = next((wb[n] for n in wb.sheetnames if "碳酸锂" in n), wb.worksheets[0])

    # 1) 找表头行：前 15 行里包含「Li2CO3」的那行（批次列表头可能是「测试项目」）
    head_row = None
    for r in range(1, min(15, ws.max_row) + 1):
        vals = [_clean(c) for c in next(ws.iter_rows(min_row=r, max_row=r, values_only=True))]
        if any("LI2CO3" in v for v in vals):
            head_row = r
            head_vals = vals
            break
    if head_row is None:
        raise SystemExit("× %s：未找到表头行（需包含「Li2CO3」列）" % os.path.basename(path))

    # 2) 列定位
    idx = {}
    used = set()
    for field, keys in FIELD_RULES:
        for k in keys:
            ck = _clean(k)
            # 先精确匹配；再退一步做包含匹配（长度 >= 2，避免 'F' 命中 'FE'）
            pos = next((i for i, v in enumerate(head_vals) if v == ck and i not in used), None)
            if pos is None and len(ck) >= 2:
                pos = next((i for i, v in enumerate(head_vals) if ck in v and i not in used), None)
            if pos is not None:
                idx[field] = pos
                used.add(pos)
                break
    # 结果判定可能有两列（外观 / 化学指标），且表头跨两行，两行都看一眼
    prev_vals = []
    if head_row > 1:
        prev_vals = [_clean(c) for c in next(ws.iter_rows(min_row=head_row - 1,
                                                          max_row=head_row - 1, values_only=True))]

    def _is_verdict_head(i):
        for hv in (head_vals[i] if i < len(head_vals) else "",
                   prev_vals[i] if i < len(prev_vals) else ""):
            if "结果判定" in hv or "外观" in hv:
                return True
        return False

    verdict_cols = [i for i in range(max(len(head_vals), len(prev_vals))) if _is_verdict_head(i)]

    missing = [f for f in ("日期", "批次", "碳酸锂含量") if f not in idx]
    if missing:
        raise SystemExit("× %s：缺少必需列 %s（表头：%s）"
                         % (os.path.basename(path), "/".join(missing),
                            [h for h in head_vals if h]))

    rows = []
    skipped_partial = 0
    non_numeric = []

    def read_num(field, raw, excel_row, non_numeric_fields):
        if field not in idx or idx[field] >= len(raw):
            return None
        value = raw[idx[field]]
        number = _num(value)
        if number is None and value is not None:
            text = str(value).strip()
            if text not in ("", "/", "-", "—", "不适用"):
                # 数值型列遇到任何非数字内容（文字、异常格式等）统一按 NULL 处理，仅留痕提示
                non_numeric.append({
                    "row": excel_row, "field": field, "value": text[:40],
                    "batch": str(batch or "").strip(),
                })
                non_numeric_fields.add(field)
        return number

    for excel_row, row in enumerate(ws.iter_rows(min_row=head_row + 1, values_only=True), head_row + 1):
        d = _date(row[idx["日期"]]) if idx["日期"] < len(row) else None
        batch = row[idx["批次"]] if idx["批次"] < len(row) else None
        batch = str(batch).strip() if batch is not None else ""
        # 源表第 13 行还有一行重复表头（检测日期 / 批次 / 合格率），不是数据。
        # 日期列可能显示「检测日期」而非空值，因此只要批次列是表头就跳过。
        if batch in ("批次", "测试项目"):
            continue
        if not d or not batch:
            # 日期、批次只出现其一的半截行不能被静默忽略，交给调用方决定是否阻断导入
            if d or batch:
                skipped_partial += 1
            continue
        verdicts = [v for v in (_verdict(row[i]) for i in verdict_cols if i < len(row)) if v is not None]
        if not verdicts:
            verdict = None
        else:
            verdict = "合格" if all(verdicts) else "不合格"
        non_numeric_fields = set()
        rows.append({
            "日期": d,
            "批次": batch,
            "碳酸锂含量": read_num("碳酸锂含量", row, excel_row, non_numeric_fields),
            "水分": read_num("水分", row, excel_row, non_numeric_fields),
            "氟含量": read_num("氟含量", row, excel_row, non_numeric_fields),
            "磁性物质": read_num("磁性物质", row, excel_row, non_numeric_fields),
            "结果判定": verdict,
            # 内部标记：哪些数值字段因非数字内容而置空，供同步校验豁免「为空」检查
            "_non_numeric_fields": sorted(non_numeric_fields),
        })
    info = {
        "sheet": ws.title, "head_row": head_row, "count": len(rows),
        "skipped_partial": skipped_partial, "non_numeric": non_numeric,
    }
    return rows, info


def li_metal(content, water):
    """锂金属量（吨）：每批固定 2 吨，含量/水分都是百分数，先折算成小数再算"""
    if content is None or water is None:
        return None
    try:
        return round(2.0 * (1.0 - float(water) / 100.0)
                     * (float(content) / 100.0) * 13.88 / 73.89, 6)
    except (TypeError, ValueError):
        return None


def _db_values(row):
    """把解析结果转换成数据库写入元组，顺序与 SQL 一致。"""
    return (
        row["日期"], row["批次"], row["碳酸锂含量"], row["水分"],
        row["氟含量"], row["磁性物质"], row["结果判定"],
        li_metal(row.get("碳酸锂含量"), row.get("水分")),
    )


def save_detailed(rows):
    """
    在一个事务内按批次 upsert，并返回新增 / 更新 / 未变化 / 写入前 / 写入后数量。
    调用方应先完成全部文件解析和校验；这里一旦失败会整体回滚。
    """
    if not rows:
        con = sqlite3.connect(DB_FILE, timeout=10)
        try:
            before = con.execute("SELECT COUNT(*) FROM Li_assay").fetchone()[0]
        finally:
            con.close()
        return {"before": before, "after": before, "new": 0, "updated": 0,
                "unchanged": 0, "written": 0}

    con = sqlite3.connect(DB_FILE, timeout=10)
    con.execute("PRAGMA busy_timeout=10000")
    try:
        con.execute("BEGIN IMMEDIATE")
        cols = [r[1] for r in con.execute("PRAGMA table_info(Li_assay)")]
        if "锂金属锂" not in cols:
            con.execute("ALTER TABLE Li_assay ADD COLUMN [锂金属锂] REAL")

        db_cols = ["日期", "批次", "碳酸锂含量", "水分", "氟含量", "磁性物质", "结果判定", "锂金属锂"]
        select_sql = "SELECT [日期],[批次],[碳酸锂含量],[水分],[氟含量],[磁性物质],[结果判定],[锂金属锂] FROM [Li_assay]"
        existing = {r[1]: tuple(r) for r in con.execute(select_sql)}
        before = len(existing)

        # 同一批次出现多次时，仅允许数据完全一致；冲突则整批失败，避免“后一条覆盖前一条”
        unique = {}
        for row in rows:
            values = _db_values(row)
            batch = values[1]
            if batch in unique and unique[batch] != values:
                raise ValueError("批次 %s 在待导入数据中内容冲突" % batch)
            unique[batch] = values

        to_write = []
        new = updated = unchanged = 0
        for batch, values in unique.items():
            old = existing.get(batch)
            if old is None:
                new += 1
                to_write.append(values)
            elif tuple(old) != values:
                updated += 1
                to_write.append(values)
            else:
                unchanged += 1

        if to_write:
            sql = """INSERT INTO Li_assay (日期,批次,碳酸锂含量,水分,氟含量,磁性物质,结果判定,锂金属锂)
                     VALUES (?,?,?,?,?,?,?,?)
                     ON CONFLICT(批次) DO UPDATE SET
                         日期=excluded.日期,
                         碳酸锂含量=excluded.碳酸锂含量,
                         水分=excluded.水分,
                         氟含量=excluded.氟含量,
                         磁性物质=excluded.磁性物质,
                         结果判定=excluded.结果判定,
                         锂金属锂=excluded.锂金属锂"""
            con.executemany(sql, to_write)
        con.commit()
        after = before + new
        return {"before": before, "after": after, "new": new, "updated": updated,
                "unchanged": unchanged, "written": len(to_write)}
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()


def save(rows):
    """兼容原入口：写入 Li_assay，返回 (写入前, 写入后)。"""
    stats = save_detailed(rows)
    return stats["before"], stats["after"]


def main():
    ap = argparse.ArgumentParser(description="化验数据导入（Li_assay）")
    ap.add_argument("files", nargs="+", help="检测报告单 xlsx 路径（可多个）")
    ap.add_argument("--sheet", help="指定工作表名（默认自动找含「碳酸锂」的表）")
    ap.add_argument("--dry-run", action="store_true", help="只解析不写库")
    args = ap.parse_args()

    all_rows = []
    for f in args.files:
        if not os.path.exists(f):
            print("× 文件不存在：%s" % f)
            continue
        rows, info = read_sheet(f, args.sheet)
        months = {}
        for r in rows:
            months[r["日期"][:7]] = months.get(r["日期"][:7], 0) + 1
        print("√ %s｜表 %s｜表头第 %d 行｜解析 %d 条｜月份 %s"
              % (os.path.basename(f), info["sheet"], info["head_row"], info["count"],
                 ", ".join("%s(%d)" % (k, v) for k, v in sorted(months.items()))))
        all_rows.extend(rows)

    if not all_rows:
        print("没有可导入的数据")
        return

    dup = {}
    for r in all_rows:
        dup[r["批次"]] = dup.get(r["批次"], 0) + 1
    rep = [k for k, v in dup.items() if v > 1]
    if rep:
        print("! 批次重复 %d 个（后出现的覆盖前面的）：%s" % (len(rep), ", ".join(rep[:5])))

    if args.dry_run:
        print("— dry-run，未写入。示例：", all_rows[0])
        return

    before, after = save(all_rows)
    print("√ 写入完成：Li_assay 行数 %d → %d（本次 %d 条，含覆盖）" % (before, after, len(all_rows)))


if __name__ == "__main__":
    sys.exit(main())
