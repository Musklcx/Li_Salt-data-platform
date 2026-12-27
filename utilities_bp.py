# -*- coding: utf-8 -*-
"""
水电汽耗蓝图
--------------
- 库：data/db_balance.db（balance 表：1 天 1 行，含 15 个水电汽底数列）
      data/db_day.db（data_103：纯水产出 / 工业水消耗 / 蒸发冷凝水 / 蒸发工作时长，1 天 3 个班组行，按日相加后使用）
- 页面：/utilities
- 接口：/api/utilities/all（日底数全量）、/api/export/utilities（Excel 导出）
- 口径：15 列均为累计表底读数（底数）。0 = 未抄表。
  日用量 = （当日有效底数 − 前日有效底数）× 电表倍率；两个有效底数之间的漏抄日按线性插值均摊，
  首个有效底数日无前值（用量为空）。插值不影响合计（合计只取决于首尾真实底数）。
  纯水产出 是当日量（非底数），按天累加 3 个班组后直接使用，不插值、不乘倍率。
  纯水表显 / 工业水表显 是 balance 表的表底读数（倍率 1），用量 = 读数差，与其它表同规则。
  （data_103 的「工业水消耗」列 2026/12/04 起页面停用，改用工业水表显口径。）
  电表倍率见 COL_RATIO：车间总表 / 60t高压1·2 为 ×4000，30t高压 ×100，其余 ×1；
  蒸汽与水的表本身就是计量单位，倍率为 1。
"""
import os
import sqlite3
from datetime import datetime, timedelta
from io import BytesIO
from flask import Blueprint, render_template, request, g, send_file
from openpyxl import Workbook

utilities_bp = Blueprint('utilities', __name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, 'data', 'db_balance.db')
# 纯水产出列在 db_day.db 的 data_103（1 天 3 个班组行），是「当日量」不是底数
DAY_DB_PATH = os.path.join(BASE_DIR, 'data', 'db_day.db')

# 15 个水电汽底数列（与 balance 表列名一致）
ELEC_COLS = ["车间总电表", "60t高压电表1", "60t高压电表2", "30t高压电表",
             "沸腾床电表", "60t低压电表", "30t低压电表", "104总电表"]
STEAM_COLS = ["车间总蒸汽", "60t总蒸汽", "30t总蒸汽", "沸腾床蒸汽", "纯水蒸汽"]
WATER_COLS = ["自来水", "工业水", "纯水表显", "工业水表显"]
ALL_COLS = ELEC_COLS + STEAM_COLS + WATER_COLS

# 用水 tab 额外列：纯水产出来自 data_103 的当日量（按天把 3 个班组相加），不插值、不乘倍率。
# 注：data_103 的「工业水消耗」列 2026/12/04 起页面停用（改用 balance「工业水表显」读数差），
#     load_daily_water 仍读取该列用于「仅用水记录」补行判定，但不下发给页面。
DAILY_WATER_COLS = ["纯水产出"]

# 冷凝水 tab 主列：蒸发冷凝水来自 data_103 当日量（3 班组相加），与纯水产出同款——不插值、不乘倍率。
# 蒸发工作时长同为该表当日量，用作冷凝水趋势图的派生曲线（与冷凝水汽耗比一起从蒸汽 tab 迁来）。
DAILY_COND_COLS = ["蒸发冷凝水"]
# 所有「当日量」列（无表底读数）：compute_usage_all 统一按当日量处理，不插值、不乘倍率
DAILY_QTY_COLS = DAILY_WATER_COLS + DAILY_COND_COLS + ["蒸发工作时长"]

# 电表倍率：表上读数 × 倍率 = 实际电量（kWh）
# 库里存的是表上原始读数，倍率只在“读数差 → 用量”这一步乘进去，
# 所以「表底读数」口径显示的仍是抄表时看到的数字。
COL_RATIO = {
    "车间总电表": 4000,
    "60t高压电表1": 4000,
    "60t高压电表2": 4000,
    "30t高压电表": 100,
    "沸腾床电表": 1,
    "60t低压电表": 1,
    "30t低压电表": 1,
    "104总电表": 1,
}

METRICS = {
    "elec":  {"name": "用电", "unit": "kWh", "cols": ELEC_COLS},
    "steam": {"name": "蒸汽", "unit": "t",   "cols": STEAM_COLS},
    # 页面/导出列顺序：自来水、工业水（读数）→ 纯水产出（日量）→ 纯水表显/工业水表显（读数）
    "water": {"name": "用水", "unit": "m³",
              "cols": ["自来水", "工业水", "纯水产出", "纯水表显", "工业水表显"]},
    # 冷凝水 tab：主列为 data_103 蒸发冷凝水当日量；趋势图另叠加两条派生曲线
    # （冷凝水汽耗比 = 蒸发冷凝水 ÷(60t总汽+30t总汽)、蒸发工作时长），均不进表格
    "cond": {"name": "冷凝水", "unit": "m³",
             "cols": ["蒸发冷凝水"]},
}


# ---------- DB（沿用 inventory_bp 的独立连接范式） ----------
def get_db():
    if 'util_db' not in g:
        g.util_db = sqlite3.connect(DB_PATH, timeout=10)
        g.util_db.row_factory = sqlite3.Row
        g.util_db.execute('PRAGMA journal_mode=WAL')
        g.util_db.execute('PRAGMA busy_timeout=5000')
    return g.util_db


@utilities_bp.teardown_request
def close_db(exc=None):
    db = g.pop('util_db', None)
    if db is not None:
        db.close()


def parse_date(s):
    try:
        return datetime.strptime(str(s).strip(), "%Y/%m/%d")
    except (ValueError, TypeError):
        return None


def load_daily_water():
    """data_103 按日汇总（1 天 3 个班组行）：纯水产出 / 蒸发冷凝水 / 蒸发工作时长 直接是当日量；
    碳酸锂仓库出库按日把 3 个班组相加（单耗分母，2026/11/10 起替代 balance 金属量口径）。
    「工业水消耗」列继续读取，仅用于「仅用水记录」补行判定，页面已停用该列（改工业水表显）。
    返回 {YYYY/MM/DD: {"纯水产出": x, "工业水消耗": y, "碳酸锂出库": z, "蒸发冷凝水": c, "蒸发工作时长": h}}；db_day.db 不存在时返回空。"""
    if not os.path.exists(DAY_DB_PATH):
        return {}
    try:
        con = sqlite3.connect(f"file:{DAY_DB_PATH}?mode=ro", uri=True)
    except sqlite3.Error:
        return {}
    out = {}
    try:
        for d, pure, ind, liout, cond, hours in con.execute(
                "SELECT [日期],[纯水产出],[工业水消耗],[碳酸锂仓库出库],[蒸发冷凝水],[蒸发工作时长] FROM [data_103]"):
            dt = parse_date(d)
            if dt is None:
                continue
            k = dt.strftime("%Y/%m/%d")
            cur = out.setdefault(k, {"纯水产出": 0.0, "工业水消耗": 0.0, "碳酸锂出库": 0.0,
                                     "蒸发冷凝水": 0.0, "蒸发工作时长": 0.0})
            cur["纯水产出"] += float(pure or 0)
            cur["工业水消耗"] += float(ind or 0)
            cur["碳酸锂出库"] += float(liout or 0)
            cur["蒸发冷凝水"] += float(cond or 0)
            cur["蒸发工作时长"] += float(hours or 0)
    except sqlite3.Error:
        return {}
    finally:
        con.close()
    return out


def load_rows():
    """全量日记录：日期格式化为 YYYY/MM/DD，15 列数值化（NULL→0），按真实日期排序。
    同时把 data_103 的纯水产出按日期并入；只有用水记录、还没抄表的日期补一行
    （其余列 0），否则刚录的用水数据在页面上看不到。"""
    cols_sql = ",".join(f"[{c}]" for c in ALL_COLS)
    rows = get_db().execute(
        f"SELECT [日期],[碳酸锂金属量],{cols_sql} FROM [balance]"
    ).fetchall()
    daily = load_daily_water()
    out = []
    seen = set()
    for r in rows:
        d = parse_date(r["日期"])
        if d is None:
            continue
        item = {"日期": d.strftime("%Y/%m/%d"), "碳酸锂金属量": float(r["碳酸锂金属量"] or 0)}
        for c in ALL_COLS:
            item[c] = float(r[c] if r[c] is not None else 0)
        w = daily.get(item["日期"])
        for c in DAILY_WATER_COLS:
            item[c] = float(w.get(c, 0.0)) if w else 0.0
        item["碳酸锂出库"] = float(w.get("碳酸锂出库", 0.0)) if w else 0.0
        item["蒸发冷凝水"] = float(w.get("蒸发冷凝水", 0.0)) if w else 0.0
        item["蒸发工作时长"] = float(w.get("蒸发工作时长", 0.0)) if w else 0.0
        seen.add(item["日期"])
        out.append((d, item))
    # 用水有记录但 balance 尚无该日的行：补一条（抄表列留 0，出库从 data_103 取）
    for k, w in daily.items():
        if k in seen:
            continue
        d = parse_date(k)
        if d is None or (w["纯水产出"] == 0 and w["工业水消耗"] == 0 and w.get("蒸发冷凝水", 0) == 0):
            continue
        item = {"日期": k, "碳酸锂金属量": 0.0, "碳酸锂出库": float(w.get("碳酸锂出库", 0.0)),
                "蒸发冷凝水": float(w.get("蒸发冷凝水", 0.0)),
                "蒸发工作时长": float(w.get("蒸发工作时长", 0.0)), "_waterOnly": True}
        for c in ALL_COLS:
            item[c] = 0.0
        for c in DAILY_WATER_COLS:
            item[c] = float(w.get(c, 0.0))
        out.append((d, item))
    out.sort(key=lambda x: x[0])
    return [item for _, item in out]


# ---------- 底数 → 有效底数/日用量（与前端 utilitiesScr.js 逻辑一致） ----------
def compute_eff(raw_series):
    """线性插值补齐中间漏抄日（0），返回 (有效底数列表, 插值标记列表)"""
    eff = list(raw_series)
    est = [False] * len(raw_series)
    first = next((i for i, v in enumerate(raw_series) if v > 0), None)
    if first is not None:
        last = first
        for i in range(first + 1, len(raw_series)):
            if raw_series[i] > 0:
                if i - last > 1:
                    step = (raw_series[i] - raw_series[last]) / (i - last)
                    for k in range(last + 1, i):
                        eff[k] = raw_series[last] + step * (k - last)
                        est[k] = True
                last = i
    return eff, est


def compute_usage_all(rows):
    """返回 (EFF, USAGE)：EFF[col][i]=插值后底数（表上读数）；USAGE[col][i]=日用量（已乘倍率，None=无前值）"""
    eff_map, usage_map = {}, {}
    n = len(rows)
    for col in ALL_COLS:
        ratio = COL_RATIO.get(col, 1)
        raw = [r[col] for r in rows]
        eff, _ = compute_eff(raw)
        eff_map[col] = eff
        usage = []
        for i in range(n):
            if eff[i] == 0:
                usage.append(0.0)
            elif i == 0 or eff[i - 1] == 0:
                usage.append(None)
            else:
                usage.append((eff[i] - eff[i - 1]) * ratio)
        usage_map[col] = usage
    # 日量列（纯水产出 / 蒸发冷凝水 / 蒸发工作时长）：无表底读数，当日量直接就是用
    for col in DAILY_QTY_COLS:
        eff_map[col] = [None] * n
        usage_map[col] = [float(r.get(col) or 0) for r in rows]
    return eff_map, usage_map


# ---------- 页面 ----------
@utilities_bp.route('/utilities')
def page_utilities():
    return render_template("utilities.html")


# ---------- 接口 ----------
@utilities_bp.route("/api/utilities/all")
def api_all():
    """日底数全量（前端自行计算插值与日用量）"""
    return {"code": 0, "msg": "ok", "data": load_rows()}


@utilities_bp.route("/api/export/utilities")
def api_export():
    """导出 Excel：key(elec/steam/water) + start/end + granularity(day/week/month) + mode(usage/reading)"""
    key = request.args.get("key", "elec")
    start = request.args.get("start", "")
    end = request.args.get("end", "")
    granularity = request.args.get("granularity", "day")
    mode = request.args.get("mode", "usage")
    if key not in METRICS:
        key = "elec"
    cols = METRICS[key]["cols"]
    if mode != "usage":
        # 日量列（纯水产出 / 蒸发冷凝水 / 蒸发工作时长）没有表底读数，底数口径不导出
        cols = [c for c in cols if c not in DAILY_QTY_COLS]
    unit = METRICS[key]["unit"]

    rows = load_rows()
    eff_map, usage_map = compute_usage_all(rows)

    # 蒸汽展示口径：碳酸锂汽 = 车间总蒸汽 − 沸腾床蒸汽（与页面 cellVal 一致）
    if key == "steam":
        eff_map["车间总蒸汽"] = [a - b for a, b in zip(eff_map["车间总蒸汽"], eff_map["沸腾床蒸汽"])]
        usage_map["车间总蒸汽"] = [
            None if (u is None or v is None) else u - v
            for u, v in zip(usage_map["车间总蒸汽"], usage_map["沸腾床蒸汽"])
        ]

    start_dt = datetime.strptime(start, "%Y-%m-%d") if start else None
    end_dt = datetime.strptime(end, "%Y-%m-%d") if end else None

    # 过滤（带原索引，便于取插值序列）
    filtered = []
    for i, r in enumerate(rows):
        d = parse_date(r["日期"])
        if start_dt and d < start_dt:
            continue
        if end_dt and d > end_dt:
            continue
        filtered.append((i, r))

    # 周聚合：自然周（周一为起点）；用量按周累加，底数取该周最后一个有效底数
    # 标签 = 该周实际首尾日期，与前端 buildView 周口径一致
    if granularity == "week":
        agg = {}
        for i, r in filtered:
            d = parse_date(r["日期"])
            monday = d - timedelta(days=d.weekday())
            wk = monday.strftime("%Y/%m/%d")
            if wk not in agg:
                agg[wk] = {"last_idx": i, "usage": {c: 0.0 for c in cols}, "_dmin": d, "_dmax": d}
            g = agg[wk]
            g["_dmin"] = min(g["_dmin"], d)
            g["_dmax"] = max(g["_dmax"], d)
            if i > g["last_idx"]:
                g["last_idx"] = i
            for c in cols:
                v = usage_map[c][i]
                if v is not None:
                    g["usage"][c] += v
        records = []
        for wk in sorted(agg):
            g = agg[wk]
            rec = {"日期": f"{g['_dmin'].strftime('%m/%d')}~{g['_dmax'].strftime('%m/%d')}"}
            for c in cols:
                rec[c] = g["usage"][c] if mode == "usage" else eff_map[c][g["last_idx"]]
            records.append(rec)
    # 月聚合：用量按月累加；底数取当月最后一个有效底数
    elif granularity == "month":
        agg = {}
        for i, r in filtered:
            m = r["日期"][:7]
            if m not in agg:
                agg[m] = {"last_idx": i, "usage": {c: 0.0 for c in cols}}
            for c in cols:
                v = usage_map[c][i]
                if v is not None:
                    agg[m]["usage"][c] += v
        records = []
        for m in sorted(agg):
            rec = {"日期": m}
            for c in cols:
                rec[c] = agg[m]["usage"][c] if mode == "usage" else eff_map[c][agg[m]["last_idx"]]
            records.append(rec)
    else:
        records = []
        for i, r in filtered:
            rec = {"日期": r["日期"]}
            for c in cols:
                rec[c] = usage_map[c][i] if mode == "usage" else eff_map[c][i]
            records.append(rec)

    # 生成 xlsx（车间总蒸汽展示名：碳酸锂汽）
    DISPLAY = {"车间总蒸汽": "碳酸锂汽"}
    if mode == "usage":
        headers = ["日期"] + [f"{DISPLAY.get(c, c)}({unit})" for c in cols]
    else:
        headers = ["日期"] + [f"{DISPLAY.get(c, c)}(表读数)" for c in cols]
    wb = Workbook()
    ws = wb.active
    ws.title = key
    ws.append(headers)
    for rec in records:
        row_vals = [rec["日期"]]
        for c in cols:
            v = rec[c]
            row_vals.append("" if v is None else round(float(v), 2))
        ws.append(row_vals)

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    mode_text = "日用量" if mode == "usage" else "底数"
    g_text = "按月" if granularity == "month" else ("按周" if granularity == "week" else "按日")
    fname = f"水电汽_{METRICS[key]['name']}_{start or 'all'}_{end or 'all'}_{g_text}_{mode_text}.xlsx"
    return send_file(buf, as_attachment=True, download_name=fname,
                     mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
