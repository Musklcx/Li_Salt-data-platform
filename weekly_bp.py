# -*- coding: utf-8 -*-
"""
周报蓝图
--------
- 库：data/db_balance.db（balance 表：电 / 汽表底读数，1 天 1 行）
      data/db_day.db（data_103：辅料日消耗 + 碳酸锂车间产出，1 天 3 个班组行）
- 页面：/weekly
- 接口：/api/weekly/all、/api/export/weekly

口径（与 utilities / unitcost 完全同源）
----------------------------------------
- 周：自然周，周一 ~ 周日为一桶；筛选起点不是周一时首段为不完整周，
  标签显示该桶实际首尾日期（如 11/27~11/30）。
- 电 / 汽日用量：底数差 × 倍率 + 漏抄日线性插值（与 utilities 页同一套逻辑）；
  周用量 = 周内逐日用量相加。
- 周吨锂电耗 = 周「合计电量」用量(kWh) ÷ 周碳酸锂车间产出量(t)
  合计电量 = 车间总电表 + 60t高压电表1 + 60t高压电表2 + 30t高压电表（逐表用量相加）
- 周吨锂汽耗 = 周「合计汽量」用量(t) ÷ 同上
  合计汽量 = 车间总蒸汽 + 60t总蒸汽 + 30t总蒸汽（原表总汽，含沸腾床）
- 周吨锂水耗 = 周「合计用水量」用量(m³) ÷ 同上（与 utilities 用水页同口径）
  合计用水量 = 自来水 + 工业水 + 工业水表显（逐表插值×倍率后相加）
- 周辅料单耗 = 周消耗（硫酸×1.84、液碱×1.35 体积折吨；除氟剂、碳酸钠、活性炭直取）
  ÷ 同上
- 分母统一：data_103「碳酸锂车间产出」按日汇总 3 班组（碳酸锂质量吨位）。
  注意：本页分母用「车间产出」，与 utilities / unitcost 的「仓库出库」口径不同，
  周报所有单耗（电/汽/辅料）一律以车间产出为分母。
- 分母为 0 的周，单耗返回 null（页面显示 —，不参与环比）。
"""
import os
import re
import sqlite3
from datetime import datetime, timedelta, date
from io import BytesIO

from flask import Blueprint, render_template, request, send_file
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from utilities_bp import COL_RATIO, compute_eff

weekly_bp = Blueprint('weekly', __name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_BALANCE = os.path.join(BASE_DIR, 'data', 'db_balance.db')
DB_DAY = os.path.join(BASE_DIR, 'data', 'db_day.db')

# 电/汽分子：合计口径（与 utilities 页一致）。逐表算用量后相加，倍率按 COL_RATIO
ELEC_TOTAL_COLS = ["车间总电表", "60t高压电表1", "60t高压电表2", "30t高压电表"]
STEAM_TOTAL_COLS = ["车间总蒸汽", "60t总蒸汽", "30t总蒸汽"]
WATER_TOTAL_COLS = ["自来水", "工业水", "工业水表显"]   # 与 utilities 用水页合计口径一致

# 辅料：库列 → 页面名（换算系数只影响消耗量/单耗，不改库）
AUX = {
    "硫酸":   ("103硫酸", 1.84),
    "液碱":   ("103液碱", 1.35),
    "除氟剂": ("除氟剂", 1.0),
    "碳酸钠": ("碳酸钠车间消耗", 1.0),
    "活性炭": ("活性炭", 1.0),
}
LI_OUT_COL = "碳酸锂车间产出"   # 单耗分母（周报口径：车间产出，非仓库出库）

DEFAULT_WEEKS = 8   # 页面默认展示：本周起往前推 7 周，共 8 个周


# ---------- 工具 ----------
def num(v):
    if v is None:
        return 0.0
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace(",", "")
    if not s:
        return 0.0
    try:
        return float(s)
    except ValueError:
        m = re.search(r"-?\d+(?:\.\d+)?", s)
        return float(m.group(0)) if m else 0.0


def parse_date(s):
    """'2026/11/24' / '2026-11-24' → datetime"""
    t = str(s or "").strip().replace("-", "/")
    try:
        return datetime.strptime(t, "%Y/%m/%d")
    except (ValueError, TypeError):
        return None


def monday_of(d):
    return (d - timedelta(days=d.weekday()))


def fmt_md(d):
    return d.strftime("%m/%d")


# ---------- 数据读取 ----------
def load_usage_daily():
    """balance 表 → {date: {"elec": kWh, "steam": t, "water": m³}}（日用量，合计口径：多表逐列算用量后相加）

    elec = 车间总电表 + 60t高压1 + 60t高压2 + 30t高压（各表独立插值、乘倍率后相加）
    steam = 车间总蒸汽 + 60t总蒸汽 + 30t总蒸汽（原表总汽，含沸腾床）
    water = 自来水 + 工业水 + 工业水表显（与 utilities 用水页同口径，纯水产出/纯水表显为产出侧不计入）
    """
    if not os.path.exists(DB_BALANCE):
        return {}
    groups = [("elec", ELEC_TOTAL_COLS), ("steam", STEAM_TOTAL_COLS),
              ("water", WATER_TOTAL_COLS)]
    all_cols = list(dict.fromkeys(ELEC_TOTAL_COLS + STEAM_TOTAL_COLS + WATER_TOTAL_COLS))
    con = sqlite3.connect(f"file:{DB_BALANCE}?mode=ro", uri=True)
    try:
        rows = con.execute(
            "SELECT [日期],%s FROM [balance]" % ",".join(f"[{c}]" for c in all_cols)
        ).fetchall()
    finally:
        con.close()

    # 按日期排序，each row = (dt, {列名: 原始读数})
    days = []
    for r in rows:
        dt = parse_date(r[0])
        if dt is None:
            continue
        days.append((dt, {c: num(r[1 + i]) for i, c in enumerate(all_cols)}))
    days.sort(key=lambda x: x[0])

    out = {}
    for key, cols in groups:
        for col in cols:
            raw = [vals[col] for _, vals in days]
            eff, _ = compute_eff(raw)
            ratio = COL_RATIO.get(col, 1)
            for i, (dt, _) in enumerate(days):
                if eff[i] == 0 or i == 0 or eff[i - 1] == 0:
                    continue  # 无前值/未启用，无当日用量
                out.setdefault(dt, {})[key] = out.get(dt, {}).get(key, 0) + \
                    (eff[i] - eff[i - 1]) * ratio
    return out


def load_aux_daily():
    """data_103 → {date: {"aux": {名: 吨}, "liOut": t}}（按日汇总 3 班组，辅料已折吨；liOut 现为车间产出）"""
    if not os.path.exists(DB_DAY):
        return {}
    con = sqlite3.connect(f"file:{DB_DAY}?mode=ro", uri=True)
    try:
        cols = [c for c, _ in AUX.values()] + [LI_OUT_COL]
        rows = con.execute(
            "SELECT [日期],%s FROM [data_103]" % ",".join(f"[{c}]" for c in cols)
        ).fetchall()
    finally:
        con.close()
    out = {}
    for r in rows:
        dt = parse_date(r[0])
        if dt is None:
            continue
        cur = out.setdefault(dt, {"aux": {k: 0.0 for k in AUX}, "liOut": 0.0})
        for i, key in enumerate(AUX):
            col, factor = AUX[key]
            cur["aux"][key] += num(r[1 + i]) * factor
        cur["liOut"] += num(r[1 + len(AUX)])
    return out


# ---------- 周聚合 ----------
def load_weeks(start=None, end=None):
    """按自然周聚合，返回按周起始排序的列表"""
    today = date.today()
    end_d = end or today
    start_d = start or (monday_of(end_d) - timedelta(weeks=DEFAULT_WEEKS - 1))
    start_dt = datetime(start_d.year, start_d.month, start_d.day)
    end_dt = datetime(end_d.year, end_d.month, end_d.day, 23, 59, 59)

    usage = load_usage_daily()
    aux = load_aux_daily()

    weeks = {}
    for dt in sorted(set(usage) | set(aux)):
        if dt < start_dt or dt > end_dt:
            continue
        m = monday_of(dt)
        w = weeks.setdefault(m, {"elec": 0.0, "steam": 0.0, "water": 0.0, "liOut": 0.0,
                                 "aux": {k: 0.0 for k in AUX}})
        u = usage.get(dt) or {}
        w["elec"] += u.get("elec") or 0
        w["steam"] += u.get("steam") or 0
        w["water"] += u.get("water") or 0
        a = aux.get(dt) or {}
        w["liOut"] += a.get("liOut") or 0
        for k in AUX:
            w["aux"][k] += (a.get("aux") or {}).get(k) or 0

    rows = []
    for m in sorted(weeks):
        w = weeks[m]
        days = [dt for dt in (set(usage) | set(aux))
                if start_dt <= dt <= end_dt and monday_of(dt) == m]
        dmin, dmax = min(days), max(days)
        base = w["liOut"]
        row = {
            "monday": m.strftime("%Y/%m/%d"),
            "start": dmin.strftime("%Y/%m/%d"),
            "end": dmax.strftime("%Y/%m/%d"),
            "label": "%s~%s" % (fmt_md(dmin), fmt_md(dmax)),
            "liOut": round(w["liOut"], 2),
            "elec": round(w["elec"], 1),
            "steam": round(w["steam"], 2),
            "water": round(w["water"], 2),
            # 该周无有效抄表（用量为 0）时单耗返回 null：页面显示 —，避免误读为“零耗”
            "elecPerT": round(w["elec"] / base, 2) if base and w["elec"] > 0 else None,
            "steamPerT": round(w["steam"] / base, 3) if base and w["steam"] > 0 else None,
            "waterPerT": round(w["water"] / base, 2) if base and w["water"] > 0 else None,
            "aux": {k: round(v, 2) for k, v in w["aux"].items()},
            "auxPerT": {k: (round(w["aux"][k] / base, 4) if base else None)
                        for k in AUX},
        }
        rows.append(row)
    return rows


def parse_arg(name):
    v = (request.args.get(name) or "").strip()
    if not v:
        return None
    return parse_date(v) and parse_date(v).date()


# ---------- 页面 ----------
@weekly_bp.route('/weekly')
def page_weekly():
    return render_template("weekly.html")


# ---------- 接口 ----------
@weekly_bp.route("/api/weekly/all")
def api_all():
    try:
        rows = load_weeks(parse_arg("start"), parse_arg("end"))
    except Exception as e:
        return {"code": 1, "msg": "读取周数据失败：%s" % e, "data": None}, 500
    return {
        "code": 0, "msg": "ok",
        "data": {
            "rows": rows,
            "auxKeys": list(AUX),
        },
    }


@weekly_bp.route("/api/export/weekly")
def api_export():
    """导出 Excel：一周一行，消耗量 + 单耗，口径与页面一致"""
    rows = load_weeks(parse_arg("start"), parse_arg("end"))

    wb = Workbook()
    ws = wb.active
    ws.title = "周报"

    head = ["周区间", "碳酸锂车间产出(t)", "用电量(kWh)", "吨锂电耗(kWh/t)",
            "蒸汽量(t)", "吨锂汽耗(t/t)", "用水量(m³)", "吨锂水耗(m³/t)"]
    for k in AUX:
        head += ["%s消耗(t)" % k, "%s单耗(t/t)" % k]
    ws.append(head)

    fill = PatternFill("solid", fgColor="205493")
    for c in ws[1]:
        c.font = Font(color="FFFFFF", bold=True, size=10)
        c.fill = fill
        c.alignment = Alignment(horizontal="center", vertical="center")

    for r in rows:
        vals = [r["label"], r["liOut"], r["elec"], r["elecPerT"],
                r["steam"], r["steamPerT"], r["water"], r["waterPerT"]]
        for k in AUX:
            vals += [r["aux"][k], r["auxPerT"][k]]
        ws.append(vals)

    ws.column_dimensions["A"].width = 14
    for i in range(2, ws.max_column + 1):
        ws.column_dimensions[get_column_letter(i)].width = 15
    ws.freeze_panes = "B2"

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    fname = "生产周报_%s.xlsx" % datetime.now().strftime("%Y%m%d")
    return send_file(buf, as_attachment=True, download_name=fname,
                     mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
